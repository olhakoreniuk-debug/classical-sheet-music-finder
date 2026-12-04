// Serves the built React app (frontend/dist) from the same origin as the API,
// so cookies, the Origin check and the Google callback share one host (ADR-0008).
// Hashed files under /assets are cached for a year; index.html is never cached.
// Paths under /api are never answered with the app: they fall through to the
// API's Problem Details 404.

import express from 'express';
import { join } from 'node:path';

export function frontendRouter(distDir) {
  const router = express.Router();
  router.use(express.static(distDir, {
    index: false,
    setHeaders(res, filePath) {
      const immutable = /[\\/]assets[\\/]/.test(filePath);
      res.set('Cache-Control', immutable ? 'public, max-age=31536000, immutable' : 'no-cache');
    },
  }));
  // Client-side routes (/, /works/42, /login …) get index.html.
  router.get('/{*path}', (req, res, next) => {
    if (req.path === '/api' || req.path.startsWith('/api/')) return next();
    res.set('Cache-Control', 'no-cache');
    res.sendFile(join(distDir, 'index.html'));
  });
  return router;
}
