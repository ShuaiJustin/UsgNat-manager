import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'path';

// https://vitejs.dev/config/
export default defineConfig({
  plugins: [react()],
  base: './',
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src/renderer'),
    },
  },
  build: {
    outDir: 'dist/renderer',
    emptyOutDir: true,
    rollupOptions: {
      output: {
        onlyExplicitManualChunks: true,
        manualChunks(id) {
          if (!id.includes('/node_modules/')) return;
          if (/\/node_modules\/(react|react-dom|scheduler)\//.test(id)) return 'react';
          if (/\/node_modules\/(@ant-design\/icons-svg|dayjs)\//.test(id)) return 'ui-data';
          if (
            /\/node_modules\/(@ant-design|rc-[^/]+|@rc-component|@emotion|classnames|stylis|scroll-into-view-if-needed|compute-scroll-into-view|@babel|copy-to-clipboard|toggle-selection|resize-observer-polyfill)\//.test(
              id
            )
          )
            return 'ui';
          if (/\/node_modules\/(i18next|react-i18next|react-router|react-router-dom)\//.test(id))
            return 'routing-i18n';
        },
      },
    },
  },
  server: {
    port: 5174,
    strictPort: true,
  },
});
