import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { buildShellBootstrap } from './vite.config.ts';
import { mobileAccess } from './capacitor.config.ts';

export default defineConfig({
  base: './',
  cacheDir: '.nimi/local/vite-mobile',
  define: {
    __NIMI_APP_MOBILE_CONFIG__: JSON.stringify(mobileAccess),
    __OM_MOBILE_BOOTSTRAP__: JSON.stringify(buildShellBootstrap('mobile')),
  },
  build: {
    outDir: 'dist-mobile',
    emptyOutDir: true,
  },
  plugins: [
    react(),
    tailwindcss(),
    {
      name: 'montage-mobile-entry',
      transformIndexHtml: {
        order: 'pre' as const,
        handler: (html: string) => html.replace('/src/main.tsx', '/src/main.mobile.tsx'),
      },
    },
  ],
  resolve: {
    dedupe: ['react', 'react-dom', 'react/jsx-runtime', 'react/jsx-dev-runtime'],
  },
});
