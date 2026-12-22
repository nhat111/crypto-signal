import cors from '@fastify/cors';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '@crypto-signal/shared';
import { needsAccessKey, registerAccessGuard } from './accessGuard.js';
import type { ApiDeps } from './deps.js';
import { registerRoutes } from './routes/index.js';

const KEY = 'test-access-key-0123456789';
let app: FastifyInstance;
let queries = 0;

/** The real routes over a pool that only counts, so "blocked" can be told from "ran and failed". */
async function build(key: string): Promise<Array<{ method: string; url: string }>> {
  queries = 0;
  const routes: Array<{ method: string; url: string }> = [];
  const pool = { query: async () => (queries++, { rows: [], rowCount: 0 }) };
  app = Fastify();
  app.addHook('onRoute', (r) => {
    for (const method of [r.method].flat()) routes.push({ method, url: r.url });
  });
  await app.register(cors, { origin: true });
  registerAccessGuard(app, key);
  registerRoutes(app, { pool, config: loadConfig(), gemConfig: null } as unknown as ApiDeps);
  await app.ready();
  return routes;
}

afterEach(() => app?.close());

describe('access guard', () => {
  it('refuses personal reads and every write without the key, before touching the database', async () => {
    await build(KEY);
    for (const [method, url] of [
      ['GET', '/api/journal'],
      ['GET', '/api/journal/summary'],
      ['GET', '/api/bot/settings/1'],
      ['GET', '/api/bot/digest/1'],
      ['GET', '/api/watches/1'],
      ['GET', '/api/airdrops/farms?chatId=web'],
      ['HEAD', '/api/journal'],
      ['DELETE', '/api/journal/1'],
      ['PATCH', '/api/journal/1'],
      ['POST', '/api/bot/register'],
    ] as const) {
      const res = await app.inject({ method, url });
      expect(res.statusCode, `${method} ${url}`).toBe(401);
      const wrong = await app.inject({ method, url, headers: { 'x-api-key': `${KEY}x` } });
      expect(wrong.statusCode, `${method} ${url} with a wrong key`).toBe(401);
    }
    expect(queries).toBe(0);
  });

  it('lets the right key through', async () => {
    await build(KEY);
    const res = await app.inject({ method: 'GET', url: '/api/journal', headers: { 'x-api-key': KEY } });
    expect(res.statusCode).toBe(200);
  });

  it('keeps market data and liveness open', async () => {
    await build(KEY);
    expect((await app.inject('/livez')).statusCode).toBe(200);
    expect((await app.inject('/api/signals')).statusCode).not.toBe(401);
  });

  it('is not walked round by another spelling of the path', async () => {
    await build(KEY);
    for (const url of ['//api/journal', '/api/%6aournal', '/api/journal/', '/API/journal', '/api/x/../journal']) {
      const res = await app.inject(url);
      expect([401, 404], url).toContain(res.statusCode);
    }
    expect(queries).toBe(0);
  });

  it('answers a browser: preflight passes and the 401 is readable cross-origin', async () => {
    await build(KEY);
    const origin = 'https://dashboard.example';
    const preflight = await app.inject({
      method: 'OPTIONS',
      url: '/api/journal/1',
      headers: { origin, 'access-control-request-method': 'PATCH', 'access-control-request-headers': 'x-api-key,content-type' },
    });
    expect(preflight.statusCode).toBe(204);
    expect(preflight.headers['access-control-allow-headers']).toContain('x-api-key');
    const refused = await app.inject({ url: '/api/journal', headers: { origin } });
    expect(refused.headers['access-control-allow-origin']).toBe(origin);
  });

  it('stays open when no key is configured', async () => {
    await build('');
    expect((await app.inject('/api/journal')).statusCode).toBe(200);
  });

  // A route that takes a chat id answers about one person. This fails when
  // such a route is added outside the guarded prefixes.
  it('covers every registered route that takes a chatId or writes', async () => {
    const routes = await build(KEY);
    const personal = routes.filter((r) => r.url.includes(':chatId') || !['GET', 'HEAD', 'OPTIONS'].includes(r.method));
    expect(personal.length).toBeGreaterThan(10);
    for (const r of personal) expect(needsAccessKey(r.method, r.url), `${r.method} ${r.url}`).toBe(true);
  });
});
