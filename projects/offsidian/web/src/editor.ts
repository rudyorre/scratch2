import {
  autocompletion,
  type Completion,
  type CompletionContext,
  type CompletionResult,
} from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import {
  bracketMatching,
  defaultHighlightStyle,
  HighlightStyle,
  indentOnInput,
  syntaxHighlighting,
} from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { highlightSelectionMatches, searchKeymap } from "@codemirror/search";
import { Compartment, EditorState } from "@codemirror/state";
import {
  drawSelection,
  dropCursor,
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
  placeholder,
} from "@codemirror/view";
import { tags as t } from "@lezer/highlight";
import { vim } from "@replit/codemirror-vim";
import { parseWikilinkInner, type ParsedWikilink } from "./markdown";
import type { FileEntry } from "./types";

export interface NoteEditorOptions {
  parent: HTMLElement;
  vimMode: boolean;
  showLineNumber: boolean;
  getFiles: () => FileEntry[];
  onChange: (content: string) => void;
  onSaveShortcut: () => void;
  onWikilinkClick: (link: ParsedWikilink) => void;
  onImagePaste: (file: File, insertAtCursor: (snippet: string) => void) => void;
}

/**
 * Vim mode is disabled on mobile/touch devices regardless of vault defaults or saved preference.
 */
export function resolveInitialVimMode(
  configVim: boolean,
  storedVim: string | null,
  isMobile: boolean,
): boolean {
  if (isMobile) return false;
  return storedVim !== null ? storedVim === "true" : configVim;
}

/**
 * Finds a [[wikilink]] or ![[embed]] enclosing `col` (0-indexed) within `lineText`.
 */
export function findWikilinkAtPos(lineText: string, col: number): ParsedWikilink | null {
  const re = /(!)?\[\[([^\r\n\]]+?)\]\]/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(lineText)) !== null) {
    const start = m.index;
    const end = start + m[0].length;
    if (col >= start && col <= end) {
      return parseWikilinkInner(m[2], Boolean(m[1]), m[0]);
    }
  }
  return null;
}

const vaultHighlightStyle = HighlightStyle.define([
  { tag: t.heading1, fontSize: "1.45em", fontWeight: "700", color: "var(--text-primary)" },
  { tag: t.heading2, fontSize: "1.28em", fontWeight: "700", color: "var(--text-primary)" },
  { tag: t.heading3, fontSize: "1.14em", fontWeight: "600", color: "var(--text-primary)" },
  { tag: [t.heading4, t.heading5, t.heading6], fontWeight: "600", color: "var(--text-primary)" },
  { tag: t.strong, fontWeight: "700", color: "var(--text-primary)" },
  { tag: t.emphasis, fontStyle: "italic" },
  { tag: t.strikethrough, textDecoration: "line-through", color: "var(--text-muted)" },
  { tag: t.link, color: "var(--accent)", textDecoration: "underline" },
  { tag: t.url, color: "var(--accent)" },
  { tag: [t.monospace, t.atom], color: "var(--code-text)" },
  { tag: t.quote, color: "var(--text-secondary)", fontStyle: "italic" },
  { tag: [t.keyword, t.operatorKeyword], color: "var(--syn-keyword)" },
  { tag: [t.string, t.special(t.string)], color: "var(--syn-string)" },
  { tag: [t.number, t.bool], color: "var(--syn-number)" },
  { tag: t.comment, color: "var(--text-muted)", fontStyle: "italic" },
  { tag: [t.variableName, t.propertyName], color: "var(--syn-var)" },
  { tag: [t.function(t.variableName), t.typeName, t.className], color: "var(--syn-fn)" },
  { tag: [t.processingInstruction, t.meta], color: "var(--text-muted)" },
]);

const editorBaseTheme = EditorView.theme({
  "&": {
    height: "100%",
    fontSize: "14.5px",
    backgroundColor: "transparent",
    color: "var(--text-primary)",
    fontFamily: "var(--font-mono)",
  },
  ".cm-scroller": {
    overflow: "auto",
    lineHeight: "1.68",
    padding: "20px 0 48px",
    fontFamily: "var(--font-mono)",
  },
  ".cm-content": {
    maxWidth: "820px",
    margin: "0 auto",
    padding: "0 28px",
    caretColor: "var(--accent)",
  },
  ".cm-gutters": {
    backgroundColor: "transparent",
    color: "var(--text-faint)",
    border: "none",
    paddingLeft: "8px",
  },
  ".cm-activeLineGutter": {
    backgroundColor: "transparent",
    color: "var(--text-secondary)",
  },
  ".cm-activeLine": {
    backgroundColor: "var(--editor-active-line)",
  },
  ".cm-selectionBackground, &.cm-focused .cm-selectionBackground, ::selection": {
    backgroundColor: "var(--accent-soft)",
  },
  ".cm-cursor, .cm-dropCursor": {
    borderLeftColor: "var(--accent)",
    borderLeftWidth: "2px",
  },
  "&.cm-focused": {
    outline: "none",
  },
  ".cm-tooltip": {
    backgroundColor: "var(--bg-elevated)",
    border: "1px solid var(--border)",
    borderRadius: "8px",
    boxShadow: "var(--shadow-md)",
    color: "var(--text-primary)",
  },
  ".cm-tooltip-autocomplete > ul": {
    fontFamily: "var(--font-sans)",
    fontSize: "13px",
    padding: "4px",
  },
  ".cm-tooltip-autocomplete > ul > li": {
    padding: "5px 8px",
    borderRadius: "5px",
  },
  ".cm-tooltip-autocomplete > ul > li[aria-selected]": {
    backgroundColor: "var(--accent-soft)",
    color: "var(--text-primary)",
  },
  ".cm-completionDetail": {
    color: "var(--text-muted)",
    marginLeft: "8px",
    fontSize: "11.5px",
  },
  ".cm-panels": {
    backgroundColor: "var(--bg-sidebar)",
    color: "var(--text-primary)",
    borderColor: "var(--border)",
  },
  ".cm-vim-panel": {
    padding: "4px 12px",
    fontFamily: "var(--font-mono)",
    fontSize: "12.5px",
    borderTop: "1px solid var(--border)",
  },
});

export class NoteEditor {
  private view: EditorView;
  private vimCompartment = new Compartment();
  private lineNumCompartment = new Compartment();
  private suppressChange = false;

  constructor(private opts: NoteEditorOptions) {
    const wikilinkSource = (context: CompletionContext): CompletionResult | null => {
      const match = context.matchBefore(/\[\[[^\]\n]*$/);
      if (!match) return null;

      const query = match.text.slice(2).toLowerCase();
      const files = this.opts.getFiles();
      const basenameCounts = new Map<string, number>();
      for (const f of files) {
        const key = f.basename.toLowerCase();
        basenameCounts.set(key, (basenameCounts.get(key) ?? 0) + 1);
      }

      const afterCursor = context.state.sliceDoc(context.pos, context.pos + 2);
      const hasClosing = afterCursor === "]]";

      const options: Completion[] = [];
      for (const f of files) {
        const haystack = [f.basename, f.path, ...(f.aliases ?? [])].join(" ").toLowerCase();
        if (query && !haystack.includes(query)) continue;

        const isAmbiguous = (basenameCounts.get(f.basename.toLowerCase()) ?? 0) > 1;
        const targetText = isAmbiguous ? f.path.replace(/\.md$/i, "") : f.basename;
        const folder = f.path.includes("/") ? f.path.slice(0, f.path.lastIndexOf("/")) : "";

        options.push({
          label: f.basename,
          detail: folder || undefined,
          type: "text",
          apply(view, _completion, from, to) {
            const insert = hasClosing ? targetText : `${targetText}]]`;
            const cursorPos = hasClosing ? from + targetText.length + 2 : from + insert.length;
            view.dispatch({
              changes: { from, to, insert },
              selection: { anchor: cursorPos },
            });
          },
        });
      }

      return {
        from: match.from + 2,
        options: options.slice(0, 60),
        filter: false,
      };
    };

    const state = EditorState.create({
      doc: "",
      extensions: [
        this.vimCompartment.of(opts.vimMode ? vim() : []),
        this.lineNumCompartment.of(opts.showLineNumber ? [lineNumbers(), highlightActiveLineGutter()] : []),
        history(),
        drawSelection(),
        dropCursor(),
        indentOnInput(),
        bracketMatching(),
        highlightActiveLine(),
        highlightSelectionMatches(),
        EditorView.lineWrapping,
        placeholder("Start writing…"),
        markdown({ base: markdownLanguage, codeLanguages: languages }),
        syntaxHighlighting(vaultHighlightStyle),
        syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
        autocompletion({
          override: [wikilinkSource],
          icons: false,
          activateOnTyping: true,
        }),
        keymap.of([
          {
            key: "Mod-s",
            run: () => {
              this.opts.onSaveShortcut();
              return true;
            },
          },
          indentWithTab,
          ...defaultKeymap,
          ...historyKeymap,
          ...searchKeymap,
        ]),
        EditorView.updateListener.of((update) => {
          if (update.docChanged && !this.suppressChange) {
            this.opts.onChange(update.state.doc.toString());
          }
        }),
        EditorView.domEventHandlers({
          mousedown: (event, view) => {
            if (!(event.metaKey || event.ctrlKey) || event.button !== 0) return false;
            const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
            if (pos === null) return false;
            const line = view.state.doc.lineAt(pos);
            const found = findWikilinkAtPos(line.text, pos - line.from);
            if (!found) return false;
            event.preventDefault();
            this.opts.onWikilinkClick(found);
            return true;
          },
          paste: (event, view) => {
            const items = event.clipboardData?.items;
            if (!items) return false;
            for (const item of Array.from(items)) {
              if (item.kind === "file" && item.type.startsWith("image/")) {
                const file = item.getAsFile();
                if (!file) continue;
                event.preventDefault();
                this.opts.onImagePaste(file, (snippet: string) => {
                  const sel = view.state.selection.main;
                  view.dispatch({
                    changes: { from: sel.from, to: sel.to, insert: snippet },
                    selection: { anchor: sel.from + snippet.length },
                  });
                  view.focus();
                });
                return true;
              }
            }
            return false;
          },
        }),
        editorBaseTheme,
      ],
    });

    this.view = new EditorView({ state, parent: opts.parent });
  }

  getContent(): string {
    return this.view.state.doc.toString();
  }

  setContent(content: string): void {
    this.suppressChange = true;
    try {
      this.view.dispatch({
        changes: { from: 0, to: this.view.state.doc.length, insert: content },
        selection: { anchor: 0 },
        scrollIntoView: true,
      });
    } finally {
      this.suppressChange = false;
    }
  }

  /** Replaces document content while preserving cursor position as closely as possible. */
  replaceContentPreservingCursor(content: string): void {
    const prevAnchor = this.view.state.selection.main.anchor;
    const nextAnchor = Math.min(prevAnchor, content.length);
    this.suppressChange = true;
    try {
      this.view.dispatch({
        changes: { from: 0, to: this.view.state.doc.length, insert: content },
        selection: { anchor: nextAnchor },
      });
    } finally {
      this.suppressChange = false;
    }
  }

  setVimMode(enabled: boolean): void {
    this.view.dispatch({
      effects: this.vimCompartment.reconfigure(enabled ? vim() : []),
    });
  }

  setLineNumbers(enabled: boolean): void {
    this.view.dispatch({
      effects: this.lineNumCompartment.reconfigure(
        enabled ? [lineNumbers(), highlightActiveLineGutter()] : [],
      ),
    });
  }

  scrollToLine(lineNumber: number): void {
    const total = this.view.state.doc.lines;
    const clamped = Math.max(1, Math.min(lineNumber, total));
    const line = this.view.state.doc.line(clamped);
    this.view.dispatch({
      selection: { anchor: line.from },
      effects: EditorView.scrollIntoView(line.from, { y: "center" }),
    });
    this.view.focus();
  }

  focus(): void {
    this.view.focus();
  }

  destroy(): void {
    this.view.destroy();
  }
}
