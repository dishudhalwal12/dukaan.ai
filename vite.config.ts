import path from 'path';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

// Paths the development server must never serve, whatever query suffix the
// request carries (`?raw`, `?url`) or whether it arrives through `/@fs/`.
// Vite's own `fs.deny` list is enforced after transforms in some versions, so
// this middleware is the authoritative gate for repository-private files.
const DENIED_PATH_PATTERNS = [
  /^\/\.env(?:\.|$)/i,
  /^\/\.git(?:\/|$)/i,
  /^\/\.claude(?:\/|$)/i,
  /^\/whatsapp(?:\/|$)/i,
  /^\/store(?:\/|$)/i,
  /^\/supabase(?:\/|$)/i,
  /^\/scripts(?:\/|$)/i,
  /^\/deploy(?:\/|$)/i,
  /^\/temp(?:\/|$)/i,
  /^\/Landing(?:\/|$)/i,
  /^\/mcp(?:\/|$)/i,
  /^\/mcp-app(?:\/|$)/i,
  /^\/api(?:\/|$)/i,
];

const DENIED_ABSOLUTE_PATTERNS = [
  /\/\.env(?:\.|$)/i,
  /\/\.git(?:\/|$)/i,
  /\/\.claude(?:\/|$)/i,
  /\/whatsapp(?:\/|$)/i,
  /\/store(?:\/|$)/i,
  /\/supabase(?:\/|$)/i,
  /\/scripts(?:\/|$)/i,
  /\/deploy(?:\/|$)/i,
  /\/temp(?:\/|$)/i,
  /\/Landing(?:\/|$)/i,
];

export function isDeniedDevRequest(rawUrl: string): boolean {
  const raw = String(rawUrl || '/');
  const pathnameRaw = raw.split('?')[0].split('#')[0];
  let pathname: string;
  try {
    pathname = decodeURIComponent(pathnameRaw);
  } catch {
    return true;
  }
  const normalized = pathname.replace(/\\/g, '/');
  if (/[\0\r\n]/.test(normalized)) return true;
  if (DENIED_PATH_PATTERNS.some((pattern) => pattern.test(normalized))) return true;
  if (normalized.startsWith('/@fs/')) {
    const absolute = normalized.slice('/@fs'.length);
    return DENIED_ABSOLUTE_PATTERNS.some((pattern) => pattern.test(absolute));
  }
  return false;
}

const devSecretGuard = () => ({
  name: 'dev-secret-guard',
  apply: 'serve' as const,
  configureServer(server: any) {
    server.middlewares.use((req: any, res: any, next: any) => {
      if (isDeniedDevRequest(req.url || '/')) {
        res.statusCode = 403;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        res.end(JSON.stringify({ error: 'forbidden' }));
        return;
      }
      next();
    });
  },
});

export default defineConfig(() => {
    return {
      server: {
        port: 3000,
        host: '0.0.0.0',
        strictPort: false,
        fs: {
          strict: true,
          deny: [
            '**/.env',
            '**/.env.*',
            '**/.git/**',
            '**/.claude/**',
            '**/whatsapp/**',
            '**/store/**',
            '**/supabase/**',
            '**/scripts/**',
            '**/deploy/**',
            '**/temp/**',
            '**/Landing/**',
          ],
        },
        proxy: {
          '/api': {
            target: 'http://localhost:5001',
            changeOrigin: true,
          },
          '/events': {
            target: 'http://localhost:5001',
            changeOrigin: true,
          }
        }
      },
      plugins: [react(), devSecretGuard()],
      publicDir: 'public',
      base: '/',
      // No `define` block: provider keys used to be injected here and shipped
      // inside the browser bundle. They now live only in .env and are read by
      // the bot (whatsapp/aiProxy.js); the client calls /api/ai/* instead.
      resolve: {
        alias: {
          '@': path.resolve(__dirname, './src'),
        }
      }
    };
});
