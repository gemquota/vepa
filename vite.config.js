import { defineConfig } from 'vite';

export default defineConfig({
  // Vercel builds serve at the root (VERCEL=1); GitHub Pages serves the
  // project page at /vepa/ (the Pages workflow passes VITE_BASE=/vepa/);
  // local dev/preview default to /vepa/vepar/ for the vepa4 launcher.
  base: process.env.VITE_BASE || '/',
  root: '.',
  build: {
    outDir: '.dist',
    crossorigin: false,
    rollupOptions: {
      input: './index.html',
    },
  },
  server: {
    headers: {
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'require-corp',
    },
    host: '0.0.0.0',
    port: 3000,
    allowedHosts: true,
  },
  worker: {
    format: 'es',
  },
});
