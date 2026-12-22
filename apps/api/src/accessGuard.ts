import { createHash, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';

export const ACCESS_KEY_HEADER = 'x-api-key';

/**
 * Routes that answer with one person's data: trades, account size, farms,
 * wallets. Everything else on this API is market data anyone may read.
 */
const PERSONAL_PREFIXES = ['/api/journal', '/api/bot/', '/api/watches', '/api/airdrops/farms'];

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Writes are guarded by method rather than by list, so a write route added
 * later is closed by default. `pattern` is the route as registered, never
 * the raw URL: matching the URL would leave `//api/journal` or a
 * percent-encoded spelling as a way round.
 */
export function needsAccessKey(method: string, pattern: string): boolean {
  return !SAFE_METHODS.has(method) || PERSONAL_PREFIXES.some((p) => pattern.startsWith(p));
}

/** Hashed first so the comparison takes the same time whatever the length. */
function sameKey(given: unknown, expected: string): boolean {
  if (typeof given !== 'string') return false;
  const sha = (s: string): Buffer => createHash('sha256').update(s).digest();
  return timingSafeEqual(sha(given), sha(expected));
}

/**
 * Register after CORS (a 401 without CORS headers reaches the browser as an
 * unexplained network error) and before the routes. An empty key leaves the
 * API open, which is how it ran before the key existed: a deploy must not
 * lock the dashboard out before its owner has set one.
 */
export function registerAccessGuard(app: FastifyInstance, accessKey: string): void {
  if (accessKey === '') return;
  app.addHook('onRequest', async (req, reply) => {
    const pattern = req.routeOptions.url;
    // No pattern = no such route; let Fastify answer 404.
    if (pattern === undefined || !needsAccessKey(req.method, pattern)) return;
    if (sameKey(req.headers[ACCESS_KEY_HEADER], accessKey)) return;
    return reply.code(401).send({ error: 'Cần khóa truy cập (API_ACCESS_KEY) cho dữ liệu cá nhân' });
  });
}
