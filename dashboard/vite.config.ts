import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react()],
  // The API serves the built dashboard at /dashboard/ (see src/app.ts).
  base: '/dashboard/',
  server: {
    port: 5173,
    // In development, send API calls to the Relay API on port 3000.
    // Same origin for the browser, so no CORS setup is needed.
    proxy: {
      '/v1': 'http://localhost:3000',
      '/health': 'http://localhost:3000',
      '/demo': 'http://localhost:3000',
    },
  },
});
