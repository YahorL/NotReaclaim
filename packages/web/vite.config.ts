import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// 127.0.0.1, not localhost: the API binds IPv4 loopback by default (HOST, packages/server/src/config.ts),
// and localhost may resolve to ::1 first.
const API = 'http://127.0.0.1:3000';

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    proxy: {
      // Every API top-level path; keep in sync with packages/server/src/app.ts route registration and docker/Caddyfile (@api / @apiData).
      // Only the server's auth endpoints live under /auth/google; /auth/callback is a
      // client-side route (the redirect-with-token landing) and must NOT be proxied.
      '/auth/google': API,
      // Password-auth endpoints, listed exactly (mirrors docker/Caddyfile) rather than
      // as an '/auth' prefix, which would shadow /auth/callback on a full-page load.
      '/auth/login': API,
      '/auth/register': API,
      '/auth/set-password': API,
      '/auth/email': API,
      // Settings → Connected apps (MCP grants). Under /auth/, never /oauth/ (the public MCP surface).
      '/auth/connected-apps': API,
      '/tasks': API,
      '/subtasks': API,
      '/habits': API,
      '/settings': API,
      '/schedule': API,
      '/calendar': API,
      '/categories': API,
      '/ws': { target: 'ws://127.0.0.1:3000', ws: true },
    },
  },
});
