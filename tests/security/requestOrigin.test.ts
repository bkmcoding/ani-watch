import { afterEach, describe, expect, it, vi } from 'vitest';
import app from '../../src/app';

// The hop handler resolves upstream; stub it so this test stays offline while
// still exercising requestOrigin (the mocked link is built from its argument).
vi.mock('../../src/services/episodeSources', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/services/episodeSources')>();
  return {
    ...actual,
    resolveEpisodePlayback: vi.fn(async (origin: string) => ({
      link: `${origin}/api/v2/hianime/watch?sub=https%3A%2F%2Fcdn.example.com%2Fx.m3u8`,
      server: 'hd-1',
    })),
  };
});

const ORIGINAL_ENV = {
  SITE_URL: process.env.SITE_URL,
  APP_URL: process.env.APP_URL,
  VERCEL_PROJECT_PRODUCTION_URL: process.env.VERCEL_PROJECT_PRODUCTION_URL,
  VERCEL_URL: process.env.VERCEL_URL,
  NODE_ENV: process.env.NODE_ENV,
};

function setEnv(name: keyof typeof ORIGINAL_ENV, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

afterEach(() => {
  for (const [name, value] of Object.entries(ORIGINAL_ENV)) {
    setEnv(name as keyof typeof ORIGINAL_ENV, value);
  }
});

function clearOriginConfig(): void {
  for (const name of [
    'SITE_URL',
    'APP_URL',
    'VERCEL_PROJECT_PRODUCTION_URL',
    'VERCEL_URL',
  ] as const) {
    delete process.env[name];
  }
}

const SPOOFED_HEADERS = { host: 'evil.example', 'x-forwarded-host': 'evil.example' };
const WATCH_PAGE = '/api/v2/hianime/watch?sub=https%3A%2F%2Fcdn.example.com%2Fx.m3u8&title=T';

describe('requestOrigin host trust', () => {
  it('uses SITE_URL on the watch page instead of a spoofed Host header', async () => {
    clearOriginConfig();
    process.env.SITE_URL = 'https://ani.watch';

    const res = await app.request(WATCH_PAGE, { headers: SPOOFED_HEADERS });

    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).not.toContain('evil.example');
    expect(body).toContain('https://ani.watch');
  });

  it('uses SITE_URL for the /watch/play redirect instead of a spoofed Host header', async () => {
    clearOriginConfig();
    process.env.SITE_URL = 'https://ani.watch';

    const res = await app.request('/api/v2/hianime/watch/play?animeEpisodeId=one-piece-1::1', {
      headers: SPOOFED_HEADERS,
    });

    expect(res.status).toBe(302);
    const location = res.headers.get('location') || '';
    expect(location.startsWith('https://ani.watch/')).toBe(true);
    expect(location).not.toContain('evil.example');
  });

  it('fails closed for a non-loopback host when SITE_URL is unset, even if NODE_ENV is unset', async () => {
    clearOriginConfig();
    delete process.env.NODE_ENV;

    const res = await app.request(`https://app.example.com${WATCH_PAGE}`, {
      headers: SPOOFED_HEADERS,
    });

    expect(res.status).toBe(500);
    const body = await res.text();
    expect(body).toContain('SITE_URL must be set');
    expect(body).not.toContain('evil.example');
  });

  it('keeps the localhost development fallback working without SITE_URL', async () => {
    clearOriginConfig();
    delete process.env.NODE_ENV;

    const res = await app.request(WATCH_PAGE, {
      headers: { 'x-forwarded-host': 'localhost:5000', 'x-forwarded-proto': 'http' },
    });

    expect(res.status).toBe(200);
  });
});
