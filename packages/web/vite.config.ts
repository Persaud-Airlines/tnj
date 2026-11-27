import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// In development the UI is served by Vite and proxies /api to the local NVR service.
export default defineConfig({
  plugins: [react()],
  build: {
    outDir: 'dist', sourcemap: false, chunkSizeWarningLimit: 700,
    rollupOptions: { output: { manualChunks: { hls: ['hls.js'], react: ['react', 'react-dom', 'react-router-dom'] } } },
  },
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:7480', ws: true, changeOrigin: false, headers: { host: '127.0.0.1:7480' },
        // The service checks Origin against Host for CSRF protection; present the dev origin as the service's own.
        configure: (proxy) => proxy.on('proxyReq', (req) => { if (req.getHeader('origin')) req.setHeader('origin', 'http://127.0.0.1:7480'); }),
      },
    },
  },
  test: { include: ['src/**/*.test.ts'] },
});
