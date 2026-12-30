import { defineConfig } from "vite";

const CORE_CM_PACKAGES = [
  "@codemirror/state/",
  "@codemirror/view/",
  "@codemirror/language/",
  "@codemirror/commands/",
  "@codemirror/autocomplete/",
  "@codemirror/search/",
  "@codemirror/lang-markdown/",
  "@lezer/common/",
  "@lezer/highlight/",
  "@lezer/lr/",
  "@lezer/markdown/",
];

export default defineConfig({
  base: "/",
  build: {
    outDir: process.env.OFFSIDIAN_UI_OUT || "../internal/ui/dist",
    emptyOutDir: true,
    sourcemap: false,
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (id.includes("@replit/codemirror-vim")) return "vendor-vim";
          if (CORE_CM_PACKAGES.some((pkg) => id.includes(pkg))) return "vendor-cm";
          if (id.includes("/marked/") || id.includes("/dompurify/")) return "vendor-md";
          return undefined;
        },
      },
    },
  },
  server: {
    port: 5173,
    proxy: {
      "/api": {
        target: "http://127.0.0.1:8087",
        changeOrigin: false,
      },
    },
  },
});
