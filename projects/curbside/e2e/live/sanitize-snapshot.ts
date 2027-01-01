import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export interface SanitizeOptions {
  /** Personal names / handles to redact (e.g. ['Rudy', 'Orre']). */
  redactNames?: string[];
  /** Optional safety cap on output length; defaults to unlimited. */
  maxHtmlLength?: number;
}

export interface SanitizeReport {
  origin: string;
  strippedScripts: number;
  strippedNoscripts: number;
  strippedIframes: number;
  strippedSvgs: number;
  strippedObjects: number;
  strippedLinks: number;
  strippedMeta: number;
  strippedComments: number;
  strippedEventHandlers: number;
  strippedHiddenInputs: number;
  strippedDataAttrs: number;
  redactedInputValues: number;
  redactedMediaUrls: number;
  redactedProfileUrls: number;
  redactedTextMatches: number;
}

const BLOCK_STRIP_TAGS = new Set([
  'script',
  'noscript',
  'iframe',
  'object',
  'svg',
  'canvas',
  'applet',
]);

const VOID_STRIP_TAGS = new Set(['embed', 'link', 'base']);

const SAFE_META_NAMES = new Set(['viewport']);

const DROP_ATTRS = new Set([
  'srcset',
  'imagesrcset',
  'nonce',
  'integrity',
  'ping',
  'data-lynx-uri',
  'data-ft',
  'data-bt',
  'data-gt',
  'data-store',
  'data-props',
  'data-state',
  'data-react-props',
  'data-initial-data',
  'data-hydration',
  'data-payload',
  'data-config',
  'data-context',
  'data-sigil',
  'data-sjs',
  'data-pagelet',
  'data-pagelet-token',
  'data-user',
  'data-viewer',
  'data-actor',
  'data-account',
  'data-profile',
  'data-hovercard',
  'data-tracking',
  'data-analytics',
  'data-telemetry',
  'data-email',
  'data-phone',
  'data-address',
  'data-location',
  'data-zip',
  'data-postal',
  'data-lat',
  'data-lng',
  'data-coords',
  'data-token',
  'data-csrf',
  'data-session',
  'data-uid',
  'data-user-id',
  'data-seller-id',
  'data-owner-id',
  'data-member-id',
]);

// Structural data-* attributes safe for Layer 3 selector replay.
const SAFE_DATA_ATTRS = new Set([
  'data-testid',
  'data-lexical-editor',
  'data-lexical-text',
  'data-redacted-media',
]);

const SENSITIVE_DATA_ATTR_NAME_RE =
  /^data-.*(?:prop|state|store|json|payload|hydration|config|context|user|profile|account|actor|viewer|member|seller|owner|auth|token|csrf|xsrf|nonce|secret|session|cookie|track|metric|analytic|telemetry|log|hover|lynx|pagelet|email|phone|tel|addr|loc|geo|lat|lng|zip|postal|city|neighb)/i;

const TEXT_ENTRY_INPUT_TYPES = new Set([
  '',
  'text',
  'email',
  'tel',
  'password',
  'search',
  'url',
  'number',
  'date',
  'datetime-local',
  'month',
  'week',
  'time',
]);

const MEDIA_URL_ATTRS = new Set(['src', 'poster', 'xlink:href', 'background']);
const LINK_URL_ATTRS = new Set(['href', 'action', 'formaction']);

const SENSITIVE_FIELD_RE =
  /(?:csrf|xsrf|token|auth|nonce|secret|session|fb_dtsg|jazoest|lsd|srt|crypted|email|e-mail|phone|mobile|tel|zip|postal|address|street|city|location|neighborhood|pickup|meetup|shipping|billing|password|passwd|ssn|name|user|contact|seller|account|profile|card|bank|venmo|zelle|paypal|search)/i;

const SENSITIVE_QUERY_KEY_RE =
  /^(?:token|auth|sig|signature|session|sid|email|phone|uid|user|user_id|c_user|xs|fb_dtsg|jazoest|lsd|hash|key|secret|code|redirect_uri|access_token|id_token|nonce|state|fbclid|gclid|fbid|profile_id|actor_id|viewer_id|seller_id|owner_id|member_id|account_id|u)$/i;

const MAILTO_URI_RE = /\bmailto:[^\s<>"')]+/gi;
const TEL_URI_RE = /\btel:[^\s<>"')]+/gi;

const EMAIL_RE =
  /\b[a-zA-Z0-9._%+-]+(?:@|&#0*64;|&#x0*40;|%40)[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}\b/gi;

const US_PHONE_RE =
  /(?:\+1\d{10}\b|(?:\+?1[\s.-]?)?(?:\(\d{3}\)[\s.-]?|\b\d{3}[\s.-])\d{3}[\s.-]\d{4}\b)/g;

const LABELED_PHONE_RE =
  /(\b(?:phone|tel|telephone|call|text|cell|mobile)\s*[:#-]?\s*)\+?1?\d{10}\b/gi;

const STREET_ADDRESS_RE =
  /\b\d{1,6}[A-Za-z]?\s+(?:(?:N|S|E|W|NE|NW|SE|SW|North|South|East|West)\.?\s+)?(?:[A-Za-z0-9][A-Za-z0-9.'-]*\s+){1,4}(?:Street|St\.?|Avenue|Ave\.?|Road|Rd\.?|Boulevard|Blvd\.?|Drive|Dr\.?|Lane|Ln\.?|Court|Ct\.?|Way|Place|Pl\.?|Circle|Cir\.?|Terrace|Ter\.?|Parkway|Pkwy\.?|Trail|Trl\.?|Highway|Hwy\.?|Loop|Plaza|Plz\.?)(?:\s*,?\s*(?:Apt|Apartment|Unit|Suite|Ste|Bldg|Floor|Fl|#)\.?\s*[A-Za-z0-9-]+)?(?:\s+(?:N|S|E|W|NE|NW|SE|SW))?(?=$|[\s,.;:!?()\]"'<])/gi;

const US_STATE_ABBR =
  '(?:A[LKSZRAEP]|C[AOT]|D[EC]|F[LM]|G[AU]|HI|I[ADLN]|K[SY]|LA|M[ADEHINOPST]|N[CDEHJMVY]|O[HKR]|P[ARW]|RI|S[CD]|T[NX]|UT|V[AIT]|W[AIVY])';

const CITY_STATE_ZIP_RE = new RegExp(
  `\\b[A-Z][a-zA-Z.'-]*(?:\\s+[A-Z][a-zA-Z.'-]*){0,3},\\s*${US_STATE_ABBR}(?:\\s+\\d{5}(?:-\\d{4})?)?\\b`,
  'g',
);

const ZIP_PLUS_4_RE = /\b\d{5}-\d{4}\b/g;
const STANDALONE_ZIP_RE = /(?<![$#\w-])\d{5}(?!\d)/g;

const JWT_RE = /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g;
const CURBSIDE_TOKEN_RE = /\bcs_[A-Za-z0-9_-]{16,}\b/g;
const DATA_URI_RE = /\bdata:[a-zA-Z0-9/+.-]+(?:;[a-zA-Z0-9=.-]+)*,[A-Za-z0-9+/=%_-]+/gi;

const PROFILE_URL_IN_TEXT_RE =
  /(?:https?:\\?\/\\?\/|\\?\/\\?\/|\b)(?:[\w-]+\.)?(?:(?:facebook|fb)\.com\\?\/(?:profile\.php(?:\?[^\s<>"']*|\\?\/[^\s<>"']*)?|marketplace\\?\/profile\\?\/[^\s<>"']*|people\\?\/[^\s<>"']*|user\\?\/[^\s<>"']*|me(?:\\?\/[^\s<>"']*)?|l\.php\?[^\s<>"']*)|nextdoor\.com\\?\/(?:profile|p|neighborhood|city)\\?\/[^\s<>"']*|ebay\.com\\?\/(?:usr|fdbk|mye|str)\\?\/[^\s<>"']*|accounts\.craigslist\.org\\?\/[^\s<>"']*)/gi;

const RELATIVE_PROFILE_URL_RE =
  /(^|[\s"'=(])(\\?\/(?:profile\.php(?:\?[^\s<>"']*|\\?\/[^\s<>"']*)?|marketplace\\?\/profile\\?\/[^\s<>"']*|people\\?\/[^\s<>"']*|usr\\?\/[^\s<>"']*|neighborhood\\?\/[^\s<>"']*))/gi;

const FACEBOOK_SAFE_PREFIXES = [
  '/marketplace/create',
  '/marketplace/you',
  '/marketplace/item',
  '/marketplace/category',
  '/marketplace/selling',
  '/marketplace',
  '/help',
  '/policies',
  '/privacy',
  '/legal',
  '/login',
  '/settings',
  '/notifications',
  '/messages',
  '/watch',
  '/groups',
  '/events',
  '/pages',
  '/gaming',
  '/saved',
  '/bookmarks',
  '/friends',
  '/photo',
  '/ajax',
  '/sharer',
];

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function parseRedactList(raw?: string): string[] {
  if (!raw) return [];
  const items = raw
    .split(/[,;\n]+/)
    .map((part) => part.trim())
    .filter((part) => part.length >= 2);
  return Array.from(new Set(items));
}

function buildNameMatchers(redactNames?: string[]): RegExp[] {
  if (!redactNames || redactNames.length === 0) return [];
  const cleaned = redactNames
    .map((n) => n.trim())
    .filter((n) => n.length >= 2);
  if (cleaned.length === 0) return [];

  const expanded = new Set<string>();
  for (const token of cleaned) {
    expanded.add(token);
    // Also split multi-word names like "Rudy Orre" into individual parts if >= 2 chars.
    const words = token.split(/\s+/).filter((w) => w.length >= 2);
    if (words.length >= 2) {
      for (const word of words) expanded.add(word);
      for (const sep of ['', '.', '_', '-']) {
        expanded.add(words.join(sep));
      }
    }
  }
  // If separate tokens like ['Rudy', 'Orre'] were passed, also scrub concatenated handle variants.
  if (cleaned.length >= 2 && cleaned.length <= 6) {
    for (let i = 0; i < cleaned.length - 1; i += 1) {
      const a = cleaned[i];
      const b = cleaned[i + 1];
      if (!/\s/.test(a) && !/\s/.test(b)) {
        for (const sep of ['', ' ', '.', '_', '-']) {
          expanded.add(`${a}${sep}${b}`);
        }
      }
    }
  }

  return Array.from(expanded)
    .sort((a, b) => b.length - a.length)
    .map((term) => {
      const escaped = escapeRegex(term);
      const startsWord = /^[A-Za-z0-9_]/.test(term);
      const endsWord = /[A-Za-z0-9_]$/.test(term);
      return new RegExp(
        `${startsWord ? '\\b' : ''}${escaped}${endsWord ? '\\b' : ''}`,
        'gi',
      );
    });
}

function safeOriginString(originUrl: string): string {
  try {
    return new URL(originUrl).origin;
  } catch {
    return 'unknown-origin';
  }
}

function hostFromOrigin(originUrl: string): string {
  try {
    return new URL(originUrl).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function decodeBasicEntities(value: string): string {
  return value
    .replace(/&quot;/gi, '"')
    .replace(/&#0*34;|&#x0*22;/gi, '"')
    .replace(/&#0*39;|&#x0*27;|&apos;/gi, "'")
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>');
}

function isSuspiciousDataAttr(attrLower: string, rawValue: string | null): boolean {
  if (!attrLower.startsWith('data-') || SAFE_DATA_ATTRS.has(attrLower)) return false;
  if (SENSITIVE_DATA_ATTR_NAME_RE.test(attrLower)) return true;
  if (rawValue === null) return false;

  const trimmed = decodeBasicEntities(rawValue).trim();
  if (trimmed.length > 120) return true;
  if (
    (trimmed.startsWith('{') && trimmed.includes(':')) ||
    (trimmed.startsWith('[') && (trimmed.includes('{') || trimmed.includes('"'))) ||
    /"[^"]{1,40}"\s*:/.test(trimmed)
  ) {
    return true;
  }
  if (/^(?:https?:\/\/|\/\/|mailto:|tel:|\/profile\.php\b|\/marketplace\/profile\/)/i.test(trimmed)) {
    return true;
  }
  return false;
}

function isPersonalProfileUrl(
  rawUrl: string,
  originHost: string,
  nameMatchers: RegExp[],
): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.startsWith('#')) return false;
  if (/^(?:mailto:|tel:|javascript:|data:)/i.test(trimmed)) return true;

  let decoded = trimmed;
  try {
    decoded = decodeURIComponent(trimmed);
  } catch {
    decoded = trimmed;
  }

  for (const re of nameMatchers) {
    re.lastIndex = 0;
    if (re.test(trimmed) || re.test(decoded)) return true;
  }
  EMAIL_RE.lastIndex = 0;
  if (EMAIL_RE.test(trimmed)) return true;
  EMAIL_RE.lastIndex = 0;
  if (EMAIL_RE.test(decoded)) return true;

  let parsed: URL;
  try {
    const base = originHost ? `https://${originHost}` : 'https://example.invalid';
    parsed = new URL(trimmed, base);
  } catch {
    return false;
  }

  const host = parsed.hostname.toLowerCase();
  const pathname = parsed.pathname;
  const pathLower = pathname.toLowerCase();

  // Facebook personal profiles / vanity links / Marketplace seller profiles / link shims
  if (host === 'facebook.com' || host.endsWith('.facebook.com') || host === 'fb.com') {
    if (
      host === 'l.facebook.com' ||
      host === 'lm.facebook.com' ||
      pathLower === '/l.php' ||
      pathLower === '/profile.php' ||
      pathLower.startsWith('/profile.php/') ||
      pathLower.startsWith('/marketplace/profile/') ||
      pathLower.startsWith('/people/') ||
      pathLower.startsWith('/user/') ||
      pathLower === '/me' ||
      pathLower.startsWith('/me/')
    ) {
      return true;
    }
    // Vanity profile URL like /rudy.orre or /rudy.orre/about
    const isSafePrefix = FACEBOOK_SAFE_PREFIXES.some(
      (prefix) => pathLower === prefix || pathLower.startsWith(`${prefix}/`),
    );
    if (
      !isSafePrefix &&
      (/^\/[a-z0-9._-]{3,}\/?$/i.test(pathname) ||
        /^\/[a-z0-9._-]{3,}\/(?:about|photos|friends|posts|videos|reels|following|followers|marketplace|reviews)(?:\/|$)/i.test(
          pathname,
        ))
    ) {
      return true;
    }
  }

  // Nextdoor personal profile & neighborhood URLs
  if (host === 'nextdoor.com' || host.endsWith('.nextdoor.com')) {
    if (
      pathLower.startsWith('/profile/') ||
      pathLower.startsWith('/p/') ||
      pathLower.startsWith('/neighborhood/') ||
      pathLower.startsWith('/city/')
    ) {
      return true;
    }
  }

  // eBay user / seller profile & account URLs
  if (host === 'ebay.com' || host.endsWith('.ebay.com')) {
    if (
      pathLower.startsWith('/usr/') ||
      pathLower.startsWith('/fdbk/') ||
      pathLower.startsWith('/mye/') ||
      pathLower.startsWith('/str/')
    ) {
      return true;
    }
  }

  // Craigslist account URLs
  if (host === 'accounts.craigslist.org' || pathLower.startsWith('/login/home')) {
    return true;
  }

  // Generic relative profile routes on any host
  if (
    /^\/(?:profile\.php|marketplace\/profile\/|people\/|usr\/|profile\/|neighborhood\/)/i.test(
      pathname,
    )
  ) {
    return true;
  }

  return false;
}

function sanitizeLinkUrl(
  rawUrl: string,
  originHost: string,
  nameMatchers: RegExp[],
): { value: string; redacted: boolean } {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.startsWith('#')) return { value: trimmed, redacted: false };
  if (/^(?:javascript:|data:|mailto:|tel:)/i.test(trimmed)) {
    return { value: '#redacted', redacted: true };
  }
  if (isPersonalProfileUrl(trimmed, originHost, nameMatchers)) {
    return { value: '#redacted-profile', redacted: true };
  }

  // Strip sensitive query parameters while preserving benign paths like ?create=true.
  const qIdx = trimmed.indexOf('?');
  if (qIdx === -1) return { value: trimmed, redacted: false };

  const hashIdx = trimmed.indexOf('#', qIdx);
  const basePart = trimmed.slice(0, qIdx);
  const queryPart = hashIdx === -1 ? trimmed.slice(qIdx + 1) : trimmed.slice(qIdx + 1, hashIdx);
  const hashPart = hashIdx === -1 ? '' : trimmed.slice(hashIdx);

  const params = new URLSearchParams(queryPart);
  let mutated = false;
  for (const key of Array.from(params.keys())) {
    const val = params.get(key) ?? '';
    const hasEmail = EMAIL_RE.test(val);
    EMAIL_RE.lastIndex = 0;
    const hasName = nameMatchers.some((re) => {
      re.lastIndex = 0;
      return re.test(val);
    });
    if (SENSITIVE_QUERY_KEY_RE.test(key) || hasEmail || hasName || val.length > 80) {
      params.delete(key);
      mutated = true;
    }
  }
  const nextQuery = params.toString();
  const rebuilt = `${basePart}${nextQuery ? `?${nextQuery}` : ''}${hashPart}`;
  return { value: rebuilt, redacted: mutated };
}

function scrubTextInternal(
  input: string,
  nameMatchers: RegExp[],
  options: { redactStandaloneZip: boolean },
): { text: string; replacements: number } {
  if (!input) return { text: input, replacements: 0 };
  let out = input;
  let count = 0;

  const replaceCount = (re: RegExp, replacement: string): void => {
    re.lastIndex = 0;
    out = out.replace(re, () => {
      count += 1;
      return replacement;
    });
  };

  replaceCount(DATA_URI_RE, '[REDACTED_DATA_URI]');
  replaceCount(MAILTO_URI_RE, '[REDACTED_EMAIL]');
  replaceCount(TEL_URI_RE, '[REDACTED_PHONE]');
  replaceCount(PROFILE_URL_IN_TEXT_RE, '[REDACTED_PROFILE_URL]');
  RELATIVE_PROFILE_URL_RE.lastIndex = 0;
  out = out.replace(RELATIVE_PROFILE_URL_RE, (_match, prefix: string) => {
    count += 1;
    return `${prefix}[REDACTED_PROFILE_URL]`;
  });
  replaceCount(EMAIL_RE, '[REDACTED_EMAIL]');
  replaceCount(US_PHONE_RE, '[REDACTED_PHONE]');
  LABELED_PHONE_RE.lastIndex = 0;
  out = out.replace(LABELED_PHONE_RE, (_match, prefix: string) => {
    count += 1;
    return `${prefix}[REDACTED_PHONE]`;
  });
  replaceCount(JWT_RE, '[REDACTED_TOKEN]');
  replaceCount(CURBSIDE_TOKEN_RE, '[REDACTED_TOKEN]');
  replaceCount(STREET_ADDRESS_RE, '[REDACTED_ADDRESS]');
  replaceCount(CITY_STATE_ZIP_RE, '[REDACTED_LOCATION]');
  replaceCount(ZIP_PLUS_4_RE, '[REDACTED_ZIP]');
  if (options.redactStandaloneZip) {
    replaceCount(STANDALONE_ZIP_RE, '[REDACTED_ZIP]');
  }

  for (const nameRe of nameMatchers) {
    replaceCount(nameRe, '[REDACTED_NAME]');
  }

  return { text: out, replacements: count };
}

/**
 * Pure text sanitizer for visible DOM text, form diagnostics, and reports.
 */
export function sanitizeText(text: string, options?: SanitizeOptions): string {
  const matchers = buildNameMatchers(options?.redactNames);
  return scrubTextInternal(text, matchers, { redactStandaloneZip: true }).text;
}

/**
 * Pure JSON diagnostic sanitizer (for CURBSIDE_DIAGNOSTIC payloads).
 */
export function sanitizeDiagnosticJson(
  diagnosticJson: string,
  options?: SanitizeOptions,
): string {
  const matchers = buildNameMatchers(options?.redactNames);
  try {
    const parsed: unknown = JSON.parse(diagnosticJson);
    const walk = (val: unknown): unknown => {
      if (typeof val === 'string') {
        return scrubTextInternal(val, matchers, { redactStandaloneZip: true }).text;
      }
      if (Array.isArray(val)) return val.map(walk);
      if (val && typeof val === 'object') {
        const result: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
          result[k] = walk(v);
        }
        return result;
      }
      return val;
    };
    return JSON.stringify(walk(parsed), null, 2);
  } catch {
    return scrubTextInternal(diagnosticJson, matchers, { redactStandaloneZip: true }).text;
  }
}

interface ParsedAttr {
  name: string;
  value: string | null;
  quote: '"' | "'" | '';
}

function escapeAttrValue(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function parseTagAttributes(attrSource: string): ParsedAttr[] {
  const attrs: ParsedAttr[] = [];
  let i = 0;
  const len = attrSource.length;

  while (i < len) {
    while (i < len && /[\s/]/.test(attrSource[i])) i += 1;
    if (i >= len) break;

    const nameStart = i;
    while (i < len && !/[\s=/>]/.test(attrSource[i])) i += 1;
    const name = attrSource.slice(nameStart, i);
    if (!name) {
      i += 1;
      continue;
    }

    while (i < len && /\s/.test(attrSource[i])) i += 1;
    if (i < len && attrSource[i] === '=') {
      i += 1;
      while (i < len && /\s/.test(attrSource[i])) i += 1;
      if (i < len && (attrSource[i] === '"' || attrSource[i] === "'")) {
        const quote = attrSource[i] as '"' | "'";
        i += 1;
        const valStart = i;
        while (i < len && attrSource[i] !== quote) i += 1;
        const value = attrSource.slice(valStart, i);
        if (i < len && attrSource[i] === quote) i += 1;
        attrs.push({ name, value, quote });
      } else {
        const valStart = i;
        while (i < len && !/[\s>]/.test(attrSource[i])) i += 1;
        attrs.push({ name, value: attrSource.slice(valStart, i), quote: '' });
      }
    } else {
      attrs.push({ name, value: null, quote: '' });
    }
  }
  return attrs;
}

function findTagEnd(html: string, start: number): number {
  let i = start;
  const len = html.length;
  let quote: '"' | "'" | null = null;
  while (i < len) {
    const ch = html[i];
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return i;
    }
    i += 1;
  }
  return len - 1;
}

function findClosingTagEnd(html: string, fromIndex: number, tagLower: string): number {
  if (tagLower === 'svg') {
    const tagRe = /<\/?svg\b[^>]*>/gi;
    tagRe.lastIndex = fromIndex;
    let depth = 1;
    let match: RegExpExecArray | null;
    while ((match = tagRe.exec(html)) !== null) {
      const token = match[0];
      if (/^<\//.test(token)) {
        depth -= 1;
        if (depth === 0) return match.index + token.length;
      } else if (!/\/\s*>$/.test(token)) {
        depth += 1;
      }
    }
    return html.length;
  }
  const closeRe = new RegExp(`<\\/${tagLower}\\s*>`, 'gi');
  closeRe.lastIndex = fromIndex;
  const match = closeRe.exec(html);
  if (!match) return html.length;
  return match.index + match[0].length;
}

function sanitizeStyleBlock(css: string, nameMatchers: RegExp[]): string {
  let cleaned = css
    .replace(/@import\s+[^;]+;/gi, '/* @import stripped */')
    .replace(/url\s*\(\s*(?:"[^"]*"|'[^']*'|[^)]*)\s*\)/gi, 'url(#redacted)');
  cleaned = scrubTextInternal(cleaned, nameMatchers, { redactStandaloneZip: false }).text;
  return cleaned;
}

/**
 * Pure HTML snapshot sanitizer with detailed redaction telemetry.
 * Strips executable code, embedded frames, inline handlers, auth/CSRF hidden input values,
 * avatars/srcset/personal profile links, and PII while preserving semantic form structure.
 */
export function sanitizeHtmlSnapshotWithReport(
  html: string,
  originUrl: string,
  options?: SanitizeOptions,
): { html: string; report: SanitizeReport } {
  const origin = safeOriginString(originUrl);
  const originHost = hostFromOrigin(originUrl);
  const nameMatchers = buildNameMatchers(options?.redactNames);

  const report: SanitizeReport = {
    origin,
    strippedScripts: 0,
    strippedNoscripts: 0,
    strippedIframes: 0,
    strippedSvgs: 0,
    strippedObjects: 0,
    strippedLinks: 0,
    strippedMeta: 0,
    strippedComments: 0,
    strippedEventHandlers: 0,
    strippedHiddenInputs: 0,
    strippedDataAttrs: 0,
    redactedInputValues: 0,
    redactedMediaUrls: 0,
    redactedProfileUrls: 0,
    redactedTextMatches: 0,
  };

  const chunks: string[] = [];
  let i = 0;
  const len = html.length;

  while (i < len) {
    const lt = html.indexOf('<', i);
    if (lt === -1) {
      const scrubbed = scrubTextInternal(html.slice(i), nameMatchers, {
        redactStandaloneZip: true,
      });
      report.redactedTextMatches += scrubbed.replacements;
      chunks.push(scrubbed.text);
      break;
    }

    if (lt > i) {
      const scrubbed = scrubTextInternal(html.slice(i, lt), nameMatchers, {
        redactStandaloneZip: true,
      });
      report.redactedTextMatches += scrubbed.replacements;
      chunks.push(scrubbed.text);
    }

    // HTML comments
    if (html.startsWith('<!--', lt)) {
      const endComment = html.indexOf('-->', lt + 4);
      report.strippedComments += 1;
      i = endComment === -1 ? len : endComment + 3;
      continue;
    }

    // DOCTYPE or processing instructions
    if (html.startsWith('<!', lt) || html.startsWith('<?', lt)) {
      const end = findTagEnd(html, lt + 2);
      const raw = html.slice(lt, end + 1);
      if (/^<!doctype\b/i.test(raw)) {
        chunks.push('<!DOCTYPE html>');
      }
      i = end + 1;
      continue;
    }

    const tagEnd = findTagEnd(html, lt + 1);
    const rawTag = html.slice(lt + 1, tagEnd);
    i = tagEnd + 1;

    // Closing tag
    if (rawTag.startsWith('/')) {
      const closeName = rawTag.slice(1).trim().split(/\s+/)[0]?.toLowerCase() ?? '';
      if (
        closeName &&
        !BLOCK_STRIP_TAGS.has(closeName) &&
        !VOID_STRIP_TAGS.has(closeName)
      ) {
        chunks.push(`</${closeName}>`);
      }
      continue;
    }

    // Opening or self-closing tag
    const tagNameMatch = /^([A-Za-z][A-Za-z0-9:-]*)/.exec(rawTag);
    if (!tagNameMatch) {
      chunks.push('&lt;');
      i = lt + 1;
      continue;
    }

    const tagName = tagNameMatch[1];
    const tagLower = tagName.toLowerCase();
    const selfClosing = /\/\s*$/.test(rawTag);
    const attrSlice = rawTag.slice(tagName.length, selfClosing ? rawTag.lastIndexOf('/') : undefined);

    // Strip dangerous/noisy block elements completely (including contents)
    if (BLOCK_STRIP_TAGS.has(tagLower)) {
      if (tagLower === 'script') report.strippedScripts += 1;
      else if (tagLower === 'noscript') report.strippedNoscripts += 1;
      else if (tagLower === 'iframe') report.strippedIframes += 1;
      else if (tagLower === 'svg') report.strippedSvgs += 1;
      else report.strippedObjects += 1;

      if (!selfClosing) {
        i = findClosingTagEnd(html, i, tagLower);
      }
      continue;
    }

    // Strip void tracking/external resource tags
    if (VOID_STRIP_TAGS.has(tagLower)) {
      if (tagLower === 'link') report.strippedLinks += 1;
      else report.strippedObjects += 1;
      continue;
    }

    // Style blocks: preserve safe layout rules, strip @import and url(...)
    if (tagLower === 'style') {
      if (selfClosing) continue;
      const closeEnd = findClosingTagEnd(html, i, 'style');
      const closeRe = /<\/style\s*>$/i;
      const innerRaw = html.slice(i, closeEnd).replace(closeRe, '');
      chunks.push(`<style>${sanitizeStyleBlock(innerRaw, nameMatchers)}</style>`);
      i = closeEnd;
      continue;
    }

    const parsedAttrs = parseTagAttributes(attrSlice);

    // Meta tags: keep only charset / viewport
    if (tagLower === 'meta') {
      const hasCharset = parsedAttrs.some((a) => a.name.toLowerCase() === 'charset');
      const nameAttr = parsedAttrs.find((a) => a.name.toLowerCase() === 'name')?.value?.toLowerCase();
      if (!hasCharset && (!nameAttr || !SAFE_META_NAMES.has(nameAttr))) {
        report.strippedMeta += 1;
        continue;
      }
    }

    // Inspect <input> type & field sensitivity before rewriting attributes
    const inputType =
      tagLower === 'input'
        ? (parsedAttrs.find((a) => a.name.toLowerCase() === 'type')?.value ?? 'text')
            .trim()
            .toLowerCase()
        : '';
    const isHiddenInput = tagLower === 'input' && inputType === 'hidden';
    const isPasswordInput = tagLower === 'input' && inputType === 'password';
    const isTextEntryInput = tagLower === 'input' && TEXT_ENTRY_INPUT_TYPES.has(inputType);
    const fieldHintText = parsedAttrs
      .filter((a) =>
        ['name', 'id', 'aria-label', 'placeholder', 'autocomplete', 'type'].includes(
          a.name.toLowerCase(),
        ),
      )
      .map((a) => a.value ?? '')
      .join(' ');
    const isSensitiveField =
      isHiddenInput ||
      isPasswordInput ||
      ((tagLower === 'input' || tagLower === 'textarea') && SENSITIVE_FIELD_RE.test(fieldHintText));

    if (isHiddenInput) {
      report.strippedHiddenInputs += 1;
    }

    const keptAttrs: string[] = [];
    let hiddenValueAdded = false;

    for (const attr of parsedAttrs) {
      const attrLower = attr.name.toLowerCase();

      // Drop malformed attribute names (e.g. broken quote nesting in raw HTML) so they can never smuggle text.
      if (!/^[a-z][a-z0-9_:-]*$/.test(attrLower)) {
        report.strippedDataAttrs += 1;
        continue;
      }

      // Strip all inline event handlers (onclick, onload, onerror, ...)
      if (/^on[a-z0-9_-]*$/.test(attrLower)) {
        report.strippedEventHandlers += 1;
        continue;
      }

      if (DROP_ATTRS.has(attrLower) || isSuspiciousDataAttr(attrLower, attr.value)) {
        if (attrLower === 'srcset' || attrLower === 'imagesrcset') {
          report.redactedMediaUrls += 1;
        } else if (attrLower.startsWith('data-')) {
          report.strippedDataAttrs += 1;
        }
        continue;
      }

      // For hidden inputs, keep only structural metadata and redact value
      if (isHiddenInput) {
        if (attrLower === 'value') {
          keptAttrs.push('value="[REDACTED_HIDDEN]"');
          hiddenValueAdded = true;
          continue;
        }
        if (['type', 'name', 'id', 'data-testid'].includes(attrLower)) {
          const val = attr.value === null ? null : scrubTextInternal(attr.value, nameMatchers, { redactStandaloneZip: false }).text;
          keptAttrs.push(val === null ? attr.name : `${attr.name}="${escapeAttrValue(val)}"`);
        }
        continue;
      }

      // Media URL attributes (src, poster, background, xlink:href): strip data: avatars & image URLs
      if (MEDIA_URL_ATTRS.has(attrLower) && attr.value !== null) {
        const trimmedVal = attr.value.trim();
        if (trimmedVal.length > 0 && !trimmedVal.startsWith('#')) {
          report.redactedMediaUrls += 1;
          keptAttrs.push('data-redacted-media="1"');
          continue;
        }
      }

      // Link/form URL attributes (href, action, formaction)
      if (LINK_URL_ATTRS.has(attrLower) && attr.value !== null) {
        const { value: cleanUrl, redacted } = sanitizeLinkUrl(attr.value, originHost, nameMatchers);
        if (redacted) report.redactedProfileUrls += 1;
        keptAttrs.push(`${attr.name}="${escapeAttrValue(cleanUrl)}"`);
        continue;
      }

      // Inline style attribute: strip url(...) and PII
      if (attrLower === 'style' && attr.value !== null) {
        const cleanedStyle = attr.value
          .replace(/url\s*\(\s*(?:"[^"]*"|'[^']*'|[^)]*)\s*\)/gi, () => {
            report.redactedMediaUrls += 1;
            return 'url(#redacted)';
          });
        const scrubbed = scrubTextInternal(cleanedStyle, nameMatchers, {
          redactStandaloneZip: false,
        });
        report.redactedTextMatches += scrubbed.replacements;
        keptAttrs.push(`style="${escapeAttrValue(scrubbed.text)}"`);
        continue;
      }

      // Clear all pre-filled text-entry input values (prevents leaking names/cities/emails/phones/handles
      // even when React obfuscates field names, while keeping clean inputs for Layer 3 replay).
      if (
        attrLower === 'value' &&
        (isTextEntryInput || isSensitiveField) &&
        attr.value !== null &&
        attr.value.trim() !== ''
      ) {
        report.redactedInputValues += 1;
        keptAttrs.push('value=""');
        continue;
      }

      // Boolean attribute (e.g. multiple, required, disabled)
      if (attr.value === null) {
        keptAttrs.push(attr.name);
        continue;
      }

      // Scrub free-text attributes aggressively; preserve structural IDs/testids safely
      const isFreeTextAttr = ['aria-label', 'placeholder', 'title', 'alt', 'value'].includes(
        attrLower,
      );
      const scrubbed = scrubTextInternal(attr.value, nameMatchers, {
        redactStandaloneZip: isFreeTextAttr,
      });
      report.redactedTextMatches += scrubbed.replacements;
      keptAttrs.push(`${attr.name}="${escapeAttrValue(scrubbed.text)}"`);
    }

    if (isHiddenInput && !hiddenValueAdded) {
      keptAttrs.push('value="[REDACTED_HIDDEN]"');
    }

    const attrPart = keptAttrs.length > 0 ? ` ${keptAttrs.join(' ')}` : '';
    chunks.push(`<${tagLower}${attrPart}${selfClosing ? ' />' : '>'}`);

    // Strip pre-filled contents inside sensitive <textarea> elements (e.g. pickup address / contact notes).
    if (tagLower === 'textarea' && isSensitiveField && !selfClosing) {
      const closeEnd = findClosingTagEnd(html, i, 'textarea');
      const innerRaw = html.slice(i, closeEnd).replace(/<\/textarea\s*>$/i, '');
      if (innerRaw.trim().length > 0) {
        report.redactedInputValues += 1;
      }
      chunks.push('</textarea>');
      i = closeEnd;
    }
  }

  const header = `<!-- Sanitized Curbside DOM snapshot | origin: ${origin} | scripts, iframes, handlers, avatars, auth tokens, and PII stripped -->\n`;
  let body = chunks.join('').replace(/\n{3,}/g, '\n\n').trim();
  if (!/^<!doctype html>/i.test(body)) {
    body = `${header}${body}\n`;
  } else {
    body = body.replace(/^<!doctype html>\s*/i, `<!DOCTYPE html>\n${header}`);
    if (!body.endsWith('\n')) body += '\n';
  }

  if (options?.maxHtmlLength && body.length > options.maxHtmlLength) {
    body = `${body.slice(0, options.maxHtmlLength)}\n<!-- truncated -->\n`;
  }

  return { html: body, report };
}

/**
 * Pure HTML snapshot sanitizer.
 * Takes a captured live DOM + origin URL and returns sanitized HTML safe for git & Layer 3 replay.
 */
export function sanitizeHtmlSnapshot(
  html: string,
  originUrl: string,
  options?: SanitizeOptions,
): string {
  return sanitizeHtmlSnapshotWithReport(html, originUrl, options).html;
}

function printCliUsage(): void {
  console.log(`Usage:
  node e2e/live/sanitize-snapshot.ts --input <raw.html|-> [--output <sanitized.html>] [--origin <url>] [--redact "Name1,Name2"]
  node e2e/live/sanitize-snapshot.ts <raw.html> [sanitized.html] [--origin <url>] [--redact "Name1,Name2"]

Options:
  --input, -i   Input HTML file path (or "-" for stdin)
  --output, -o  Output file path (prints to stdout if omitted)
  --origin      Origin URL of the captured page (default: https://example.com)
  --redact      Comma-separated personal names/handles to redact (merges with CURBSIDE_REDACT env)
  --help, -h    Show this help`);
}

function runCli(argv: string[]): void {
  let inputPath: string | undefined;
  let outputPath: string | undefined;
  let originUrl = 'https://example.com';
  let redactArg = '';
  const positional: string[] = [];

  const normalized: string[] = [];
  for (const raw of argv) {
    if (raw.startsWith('--') && raw.includes('=')) {
      const eq = raw.indexOf('=');
      normalized.push(raw.slice(0, eq), raw.slice(eq + 1));
    } else {
      normalized.push(raw);
    }
  }

  for (let idx = 0; idx < normalized.length; idx += 1) {
    const arg = normalized[idx];
    if (arg === '--help' || arg === '-h') {
      printCliUsage();
      return;
    }
    if (arg === '--input' || arg === '-i') {
      inputPath = normalized[++idx];
    } else if (arg === '--output' || arg === '-o') {
      outputPath = normalized[++idx];
    } else if (arg === '--origin') {
      originUrl = normalized[++idx] ?? originUrl;
    } else if (arg === '--redact') {
      redactArg = normalized[++idx] ?? '';
    } else if (!arg.startsWith('-')) {
      positional.push(arg);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  inputPath = inputPath ?? positional[0];
  outputPath = outputPath ?? positional[1];

  if (!inputPath) {
    printCliUsage();
    process.exitCode = 1;
    return;
  }

  const rawHtml =
    inputPath === '-'
      ? fs.readFileSync(0, 'utf8')
      : fs.readFileSync(path.resolve(inputPath), 'utf8');

  const redactNames = Array.from(
    new Set([
      ...parseRedactList(process.env.CURBSIDE_REDACT),
      ...parseRedactList(redactArg),
    ]),
  );

  const { html, report } = sanitizeHtmlSnapshotWithReport(rawHtml, originUrl, { redactNames });

  if (outputPath) {
    const resolvedOut = path.resolve(outputPath);
    fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
    fs.writeFileSync(resolvedOut, html, 'utf8');
    console.error(
      `Sanitized snapshot written to ${resolvedOut} ` +
        `(scripts=${report.strippedScripts}, iframes=${report.strippedIframes}, ` +
        `hiddenInputs=${report.strippedHiddenInputs}, dataAttrs=${report.strippedDataAttrs}, ` +
        `inputValues=${report.redactedInputValues}, handlers=${report.strippedEventHandlers}, ` +
        `media=${report.redactedMediaUrls}, profiles=${report.redactedProfileUrls}, ` +
        `textRedactions=${report.redactedTextMatches})`,
    );
  } else {
    process.stdout.write(html);
  }
}

const isMain =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  try {
    runCli(process.argv.slice(2));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  }
}
