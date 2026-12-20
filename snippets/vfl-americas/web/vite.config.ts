import { defineConfig } from 'vite';

export default defineConfig({
  build: {
    outDir: '../internal/ui/dist',
    emptyOutDir: true,
    target: 'es2022',
    minify: 'esbuild',
  },
  server: {
    proxy: {
      '/api': 'http://127.0.0.1:8084',
    },
  },
});
