import { afterEach, describe, expect, it, vi } from 'vitest';
import app from '../../src/app';
import {
  fetchStreamWithRedirects,
  StreamUrlError,
  type StreamRequestInit,
} from '../../src/lib/mediaProxyCore';
import { fetchFromAddress } from '../../src/lib/pinnedFetch';

// The proxy checks DNS answers; keep these tests offline. Only the internal
// fixture resolves to a private address.
vi.mock('../../src/lib/hostResolver', () => ({
  resolveHostAddresses: vi.fn(async (hostname: string) =>
    hostname === 'internal.example.com' ? ['10.0.0.5'] : ['93.184.216.34']
  ),
}));

// Delegate the pinned transport to the stubbed global fetch so the existing
// fixtures still drive responses; pinning itself is covered separately.
vi.mock('../../src/lib/pinnedFetch', () => ({
  fetchFromAddress: vi.fn((url: string, init: StreamRequestInit) => globalThis.fetch(url, init)),
}));

function redirectTo(location: string, status = 302): Response {
  return new Response(null, { status, headers: { location } });
}

function ok(body = '#EXTM3U'): Response {
  return new Response(body, { status: 200 });
}

function stubFetch(handler: (url: string) => Response): string[] {
  const calls: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string | URL) => {
      const url = String(input);
      calls.push(url);
      return handler(url);
    })
  );
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.MEDIA_PROXY_SECRET;
});

describe('Proxy redirect re-validation (SSRF)', () => {
  it('follows redirects that stay on public https hosts', async () => {
    const calls = stubFetch(url =>
      url === 'https://cdn.example.com/master.m3u8'
        ? redirectTo('https://cdn2.example.com/media.m3u8')
        : ok()
    );

    const res = await fetchStreamWithRedirects('https://cdn.example.com/master.m3u8');

    expect(res.status).toBe(200);
    expect(calls).toEqual([
      'https://cdn.example.com/master.m3u8',
      'https://cdn2.example.com/media.m3u8',
    ]);
  });

  it('rejects a redirect to the cloud metadata IP without fetching it', async () => {
    const calls = stubFetch(() => redirectTo('https://169.254.169.254/latest/meta-data/'));

    await expect(fetchStreamWithRedirects('https://cdn.example.com/a.m3u8')).rejects.toBeInstanceOf(
      StreamUrlError
    );
    expect(calls).toEqual(['https://cdn.example.com/a.m3u8']);
  });

  it('rejects a redirect to a hex IPv4-mapped IPv6 host', async () => {
    const calls = stubFetch(() => redirectTo('https://[::ffff:a9fe:a9fe]/latest/meta-data/'));

    await expect(fetchStreamWithRedirects('https://cdn.example.com/a.m3u8')).rejects.toThrow(
      /host not allowed/i
    );
    expect(calls).toEqual(['https://cdn.example.com/a.m3u8']);
  });

  it('rejects protocol downgrades and protocol-relative internal redirects', async () => {
    stubFetch(() => redirectTo('http://169.254.169.254/latest/meta-data/'));
    await expect(fetchStreamWithRedirects('https://cdn.example.com/a.m3u8')).rejects.toThrow(
      /https/i
    );

    stubFetch(() => redirectTo('//127.0.0.1:8080/internal'));
    await expect(fetchStreamWithRedirects('https://cdn.example.com/a.m3u8')).rejects.toBeInstanceOf(
      StreamUrlError
    );
  });

  it('stops after the redirect limit', async () => {
    const calls = stubFetch(() => redirectTo('https://cdn.example.com/loop.m3u8'));

    await expect(fetchStreamWithRedirects('https://cdn.example.com/loop.m3u8')).rejects.toThrow(
      /too many redirects/i
    );
    expect(calls.length).toBe(1 + 5);
  });

  it('blocks SSRF redirects through the HLS proxy', async () => {
    delete process.env.MEDIA_PROXY_SECRET;
    const calls = stubFetch(() => redirectTo('https://[::ffff:a9fe:a9fe]/latest/meta-data/'));

    const res = await app.request(
      '/api/v2/hianime/hls?url=' + encodeURIComponent('https://cdn.example.com/master.m3u8')
    );

    expect(res.status).toBe(502);
    expect(calls).toEqual(['https://cdn.example.com/master.m3u8']);
  });

  it('blocks a redirect whose hostname resolves to a private address', async () => {
    delete process.env.MEDIA_PROXY_SECRET;
    const calls = stubFetch(() => redirectTo('https://internal.example.com/private.m3u8'));

    const res = await app.request(
      '/api/v2/hianime/hls?url=' + encodeURIComponent('https://cdn.example.com/master.m3u8')
    );

    expect(res.status).toBe(502);
    expect(calls).toEqual(['https://cdn.example.com/master.m3u8']);
  });

  it('connects to the address validation approved instead of re-resolving', async () => {
    delete process.env.MEDIA_PROXY_SECRET;
    const calls = stubFetch(() => new Response('segment', { status: 200 }));

    const res = await app.request(
      '/api/v2/hianime/hls?url=' + encodeURIComponent('https://cdn.example.com/seg.ts')
    );

    expect(res.status).toBe(200);
    expect(calls).toEqual(['https://cdn.example.com/seg.ts']);
    expect(vi.mocked(fetchFromAddress)).toHaveBeenCalledWith(
      'https://cdn.example.com/seg.ts',
      expect.objectContaining({ headers: expect.any(Object) }),
      '93.184.216.34'
    );
  });

  it('pins each redirect hop to its own validated address without calling fetch', async () => {
    const calls: Array<[string, string]> = [];
    const globalFetch = vi.fn(async () => new Response('should not be used', { status: 200 }));
    vi.stubGlobal('fetch', globalFetch);

    const response = await fetchStreamWithRedirects(
      'https://cdn.example.com/master.m3u8',
      {},
      {
        resolve: async rawUrl => ({
          url: new URL(rawUrl),
          address: rawUrl.includes('cdn2.') ? '93.184.216.35' : '93.184.216.34',
        }),
        transport: async (url, _init, address) => {
          calls.push([url, address]);
          return url.includes('cdn2.')
            ? new Response('#EXTM3U', { status: 200 })
            : redirectTo('https://cdn2.example.com/media.m3u8', 301);
        },
      }
    );

    expect(response.status).toBe(200);
    expect(response.url).toBe('https://cdn2.example.com/media.m3u8');
    expect(calls).toEqual([
      ['https://cdn.example.com/master.m3u8', '93.184.216.34'],
      ['https://cdn2.example.com/media.m3u8', '93.184.216.35'],
    ]);
    expect(globalFetch).not.toHaveBeenCalled();
  });

  it('refuses pinned resolution without a transport', async () => {
    await expect(
      fetchStreamWithRedirects(
        'https://cdn.example.com/a.m3u8',
        {},
        { resolve: async rawUrl => ({ url: new URL(rawUrl), address: '93.184.216.34' }) }
      )
    ).rejects.toThrow(/requires a transport/);
  });

  it('blocks SSRF redirects through the VTT proxy', async () => {
    const calls = stubFetch(() => redirectTo('https://169.254.169.254/latest/meta-data/'));

    const res = await app.request(
      '/api/v2/hianime/vtt?url=' + encodeURIComponent('https://cdn.anipixcdn.co/sub.vtt')
    );

    expect(res.status).toBe(502);
    expect(calls).toEqual(['https://cdn.anipixcdn.co/sub.vtt']);
  });

  it('rejects a direct IPv4-mapped IPv6 target before any fetch', async () => {
    const calls = stubFetch(() => ok());

    const res = await app.request(
      '/api/v2/hianime/hls?url=' + encodeURIComponent('https://[::ffff:a9fe:a9fe]/x.m3u8')
    );

    expect(res.status).toBe(400);
    expect(calls).toEqual([]);
  });
});
