import { defineConfig, type Plugin } from 'vite';

/**
 * Dev/preview security headers for the isolated fields origin. In production these are
 * enforced at the edge/static server; `frame-ancestors` (header-only) is the anti-clickjacking
 * control that allowlists the embedding apps.
 */
function securityHeaders(): Plugin {
  const apiUrl = process.env.VITE_VAULT_API_URL ?? 'http://localhost:8080';
  const ancestors = process.env.VITE_FRAME_ANCESTORS ?? 'http://localhost:3000';
  const csp = [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    `connect-src 'self' ${apiUrl}`,
    `frame-ancestors ${ancestors}`,
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ');

  const apply = (res: { setHeader: (name: string, value: string) => void }) => {
    res.setHeader('Content-Security-Policy', csp);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
  };

  return {
    name: 'lockbox-security-headers',
    configureServer(server) {
      server.middlewares.use((_req, res, next) => {
        apply(res);
        next();
      });
    },
    configurePreviewServer(server) {
      server.middlewares.use((_req, res, next) => {
        apply(res);
        next();
      });
    },
  };
}

export default defineConfig({
  server: { port: 5173, strictPort: true },
  preview: { port: 5173, strictPort: true },
  build: { target: 'es2022', sourcemap: false },
  plugins: [securityHeaders()],
});
