import { afterEach, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { getClientIp, rateLimiter, RateLimitStore } from '../../src/middleware/rateLimit';

const originalVercel = process.env.VERCEL;
const originalTrustedHeader = process.env.TRUSTED_CLIENT_IP_HEADER;

afterEach(() => {
  if (originalVercel === undefined) delete process.env.VERCEL;
  else process.env.VERCEL = originalVercel;
  if (originalTrustedHeader === undefined) delete process.env.TRUSTED_CLIENT_IP_HEADER;
  else process.env.TRUSTED_CLIENT_IP_HEADER = originalTrustedHeader;
});

function limitedApp(options: Parameters<typeof rateLimiter>[0]) {
  const app = new Hono();
  app.use('/limited', rateLimiter(options));
  app.get('/limited', c => c.json({ ip: getClientIp(c) }));
  return app;
}

describe('Rate limit client identity', () => {
  it('ignores client-supplied headers when there is no trusted header or peer address', async () => {
    delete process.env.VERCEL;
    delete process.env.TRUSTED_CLIENT_IP_HEADER;

    const app = limitedApp({ max: 1, windowMs: 60_000, store: new RateLimitStore(100) });

    const first = await app.request('/limited', {
      headers: { 'cf-connecting-ip': '203.0.113.7', 'x-real-ip': '203.0.113.8' },
    });
    expect(first.status).toBe(200);
    expect((await first.json()).ip).toBe('anonymous');

    // Rotating the spoofed headers must not open a fresh bucket.
    const second = await app.request('/limited', {
      headers: { 'cf-connecting-ip': '198.51.100.7', 'x-real-ip': '198.51.100.8' },
    });
    expect(second.status).toBe(429);
  });

  it('keys on Vercel-owned x-vercel-forwarded-for, never on spoofable headers', async () => {
    process.env.VERCEL = '1';
    delete process.env.TRUSTED_CLIENT_IP_HEADER;

    const app = limitedApp({ max: 1, windowMs: 60_000, store: new RateLimitStore(100) });

    // Vercel's env is the Node shape; the platform header must beat the socket address.
    const first = await app.request(
      '/limited',
      { headers: { 'x-vercel-forwarded-for': '203.0.113.7', 'cf-connecting-ip': '1.1.1.1' } },
      { incoming: { socket: { remoteAddress: '10.0.0.1' } } }
    );
    expect(first.status).toBe(200);
    expect((await first.json()).ip).toBe('203.0.113.7');

    // Same platform-visible client, different spoofed headers → still limited.
    const sameClient = await app.request('/limited', {
      headers: { 'x-vercel-forwarded-for': '203.0.113.7', 'cf-connecting-ip': '9.9.9.9' },
    });
    expect(sameClient.status).toBe(429);

    // Different platform-visible client → own bucket.
    const otherClient = await app.request('/limited', {
      headers: { 'x-vercel-forwarded-for': '198.51.100.7', 'cf-connecting-ip': '1.1.1.1' },
    });
    expect(otherClient.status).toBe(200);
  });

  it('allows an explicit trusted-header opt-in for other deployments', async () => {
    delete process.env.VERCEL;
    process.env.TRUSTED_CLIENT_IP_HEADER = 'cf-connecting-ip';

    const app = limitedApp({ max: 1, windowMs: 60_000, store: new RateLimitStore(100) });

    expect(
      (await app.request('/limited', { headers: { 'cf-connecting-ip': '203.0.113.7' } })).status
    ).toBe(200);
    expect(
      (await app.request('/limited', { headers: { 'cf-connecting-ip': '203.0.113.7' } })).status
    ).toBe(429);
    expect(
      (await app.request('/limited', { headers: { 'cf-connecting-ip': '198.51.100.9' } })).status
    ).toBe(200);
  });

  it('keys on the Bun peer address when no header is configured', async () => {
    delete process.env.VERCEL;
    delete process.env.TRUSTED_CLIENT_IP_HEADER;

    const app = limitedApp({ max: 1, windowMs: 60_000, store: new RateLimitStore(100) });
    const peer = (address: string) => ({ requestIP: () => ({ address }) });

    const first = await app.request(
      '/limited',
      { headers: { 'cf-connecting-ip': '1.1.1.1' } },
      peer('203.0.113.7')
    );
    expect(first.status).toBe(200);
    expect((await first.json()).ip).toBe('203.0.113.7');

    // Rotating a spoofed header does not open a new bucket for the same peer.
    const samePeer = await app.request(
      '/limited',
      { headers: { 'cf-connecting-ip': '9.9.9.9' } },
      peer('203.0.113.7')
    );
    expect(samePeer.status).toBe(429);

    // A different connection gets its own bucket.
    const otherPeer = await app.request('/limited', {}, peer('198.51.100.7'));
    expect(otherPeer.status).toBe(200);
  });

  it('keys on the Node peer address passed by @hono/node-server', async () => {
    delete process.env.VERCEL;
    delete process.env.TRUSTED_CLIENT_IP_HEADER;

    const app = limitedApp({ max: 1, windowMs: 60_000, store: new RateLimitStore(100) });
    const env = { incoming: { socket: { remoteAddress: '203.0.113.9' } } };

    const first = await app.request('/limited', {}, env);
    expect(first.status).toBe(200);
    expect((await first.json()).ip).toBe('203.0.113.9');

    expect((await app.request('/limited', {}, env)).status).toBe(429);
  });

  it('prefers a configured trusted header over the peer address for both adapters', async () => {
    delete process.env.VERCEL;
    process.env.TRUSTED_CLIENT_IP_HEADER = 'cf-connecting-ip';

    // Bun's Server and @hono/node-server's { incoming } pair.
    const environments = [
      (address: string) => ({ requestIP: () => ({ address }) }),
      (address: string) => ({ incoming: { socket: { remoteAddress: address } } }),
    ];

    for (const envFor of environments) {
      const app = limitedApp({ max: 1, windowMs: 60_000, store: new RateLimitStore(100) });
      const header = { 'cf-connecting-ip': '198.51.100.7' };

      const first = await app.request('/limited', { headers: header }, envFor('203.0.113.9'));
      expect((await first.json()).ip).toBe('198.51.100.7');

      // Rotating the peer does not open a new bucket: the header keys the limit.
      expect(
        (await app.request('/limited', { headers: header }, envFor('203.0.113.10'))).status
      ).toBe(429);

      // A different header gets its own bucket, even from the same peer.
      const other = await app.request(
        '/limited',
        { headers: { 'cf-connecting-ip': '198.51.100.8' } },
        envFor('203.0.113.9')
      );
      expect(other.status).toBe(200);
    }
  });

  it('falls back to the peer address when the trusted header is absent', async () => {
    delete process.env.VERCEL;
    process.env.TRUSTED_CLIENT_IP_HEADER = 'cf-connecting-ip';

    const app = limitedApp({ max: 1, windowMs: 60_000, store: new RateLimitStore(100) });

    const res = await app.request(
      '/limited',
      {},
      { incoming: { socket: { remoteAddress: '203.0.113.9' } } }
    );

    expect((await res.json()).ip).toBe('203.0.113.9');
  });
});

describe('Rate limit store bounds', () => {
  it('caps tracked clients and evicts the oldest entries', () => {
    const store = new RateLimitStore(3);

    for (let i = 0; i < 20; i++) {
      store.hit(`203.0.113.${i}`, 1_000, 60_000);
    }

    expect(store.size()).toBe(3);
    expect(store.has('203.0.113.19')).toBe(true);
    expect(store.has('203.0.113.0')).toBe(false);
  });

  it('drops expired windows before evicting live ones', () => {
    const store = new RateLimitStore(2);

    store.hit('a', 1_000, 100);
    store.hit('b', 1_000, 100);
    store.hit('c', 2_000, 100); // a and b have expired by now

    expect(store.size()).toBe(1);
    expect(store.has('c')).toBe(true);
    expect(store.has('a')).toBe(false);
  });

  it('rejects a store size below one', () => {
    expect(new RateLimitStore(0).maxEntries).toBe(1);
  });
});
