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
    proxy: { '/api': { target: 'http://127.0.0.1:7480', ws: true, changeOrigin: false, headers: { host: '127.0.0.1:7480' } } },
  },
  test: { include: ['src/**/*.test.ts'] },
});
