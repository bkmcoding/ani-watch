import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import app from '../../src/app';
import { getClientIp, rateLimiter, RateLimitStore } from '../../src/middleware/rateLimit';

/**
 * End-to-end cover for the Node/Vercel adapter: `getRequestListener` passes
 * `{ incoming, outgoing }` as Hono's env, so the limiter must read the peer
 * from `incoming.socket.remoteAddress`. The unit tests simulate that shape;
 * this serves the real app and checks it over a real socket.
 */
const PATH = '/__peer-rate-limit';
const SPOOFED_HEADERS = {
  'cf-connecting-ip': '203.0.113.9',
  'x-real-ip': '203.0.113.10',
  'x-forwarded-for': '203.0.113.11',
};

const originalVercel = process.env.VERCEL;
const originalTrustedHeader = process.env.TRUSTED_CLIENT_IP_HEADER;

let server: ReturnType<typeof serve>;
let agent: http.Agent;
let port = 0;

type Reply = {
  status: number;
  key: string;
  remote: string | null;
  localPort: number;
  remaining: string | undefined;
  retryAfter: string | undefined;
};

function request(): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = http.get(
      { host: '127.0.0.1', port, path: PATH, agent, headers: SPOOFED_HEADERS },
      res => {
        const localPort = req.socket.localPort ?? 0;
        let body = '';
        res.setEncoding('utf8');
        res.on('data', chunk => (body += chunk));
        res.on('end', () => {
          try {
            const parsed = JSON.parse(body) as { key?: string; remote?: string | null };
            resolve({
              status: res.statusCode ?? 0,
              key: parsed.key ?? '',
              remote: parsed.remote ?? null,
              localPort,
              remaining: res.headers['x-ratelimit-remaining'] as string | undefined,
              retryAfter: res.headers['retry-after'] as string | undefined,
            });
          } catch (error) {
            reject(error);
          }
        });
      }
    );
    req.on('error', reject);
  });
}

beforeAll(async () => {
  // No trusted header, so the key must come from the connection itself.
  delete process.env.VERCEL;
  delete process.env.TRUSTED_CLIENT_IP_HEADER;

  const store = new RateLimitStore(10);
  app.use(PATH, rateLimiter({ max: 1, windowMs: 60_000, store }));
  app.get(PATH, c => {
    const env = c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined;
    return c.json({
      key: getClientIp(c),
      remote: env?.incoming?.socket?.remoteAddress ?? null,
    });
  });

  agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
  await new Promise<void>((resolve, reject) => {
    server = serve({ fetch: app.fetch, port: 0, hostname: '127.0.0.1' }, (info: AddressInfo) => {
      port = info.port;
      resolve();
    });
    server.once('error', reject);
  });
});

afterAll(async () => {
  agent?.destroy();
  if (server) await new Promise<void>(resolve => server.close(() => resolve()));
  if (originalVercel === undefined) delete process.env.VERCEL;
  else process.env.VERCEL = originalVercel;
  if (originalTrustedHeader === undefined) delete process.env.TRUSTED_CLIENT_IP_HEADER;
  else process.env.TRUSTED_CLIENT_IP_HEADER = originalTrustedHeader;
});

describe('Rate limit identity through @hono/node-server', () => {
  it('keys on the socket address and 429s a second request on the same connection', async () => {
    const first = await request();
    const second = await request();

    // Same socket both times, so the second hit must land in the same bucket.
    expect(first.localPort).toBeGreaterThan(0);
    expect(second.localPort).toBe(first.localPort);

    expect(first.status).toBe(200);
    expect(first.key).not.toBe('anonymous');
    expect(first.key).not.toBe(SPOOFED_HEADERS['cf-connecting-ip']);
    expect(first.key).toBe(first.remote);
    expect(first.key).toMatch(/^(127\.0\.0\.1|::1|::ffff:127\.0\.0\.1)$/);
    expect(first.remaining).toBe('0');

    expect(second.status).toBe(429);
    expect(Number(second.retryAfter)).toBeGreaterThan(0);
  });
});
