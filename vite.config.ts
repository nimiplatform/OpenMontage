import { readFileSync } from 'node:fs';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';
import { nimiAppVitePlugin, parseAppManifestV2, projectShellBootstrapFromManifest } from '@nimiplatform/app-tools/vite';

const manifest = parseAppManifestV2(readFileSync(new URL('./nimi.app.yaml', import.meta.url), 'utf8'));

export function buildShellBootstrap(carrier: 'native' | 'mobile') {
  return projectShellBootstrapFromManifest(manifest, { carrier });
}

export default defineConfig({
  base: './',
  cacheDir: '.nimi/local/vite-desktop',
  define: {
    __OM_DESKTOP_BOOTSTRAP__: JSON.stringify(buildShellBootstrap('native')),
  },
  build: {
    outDir: 'dist',
    emptyOutDir: true,
  },
  server: {
    watch: {
      ignored: [
        '**/.nimi/local/**',
        '**/android/**',
        '**/dist/**',
        '**/dist-web/**',
        '**/dist-mobile/**',
        '**/dist-electron/**',
        '**/dist-electron-package/**',
      ],
    },
  },
  plugins: [
    nimiAppVitePlugin({ root: import.meta.dirname }),
    react(),
    tailwindcss(),
  ],
  resolve: {
    dedupe: ['react', 'react-dom', 'react/jsx-runtime', 'react/jsx-dev-runtime'],
  },
});
