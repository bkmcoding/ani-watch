import { afterEach, describe, expect, it, vi } from 'vitest';
import app from '../../src/app';
import worker from '../../workers/media-proxy/src/index';
import {
  fetchStreamWithRedirects,
  MAX_HLS_SEGMENT_BYTES,
  readBodyCapped,
  StreamResponseTooLargeError,
  type StreamRequestInit,
} from '../../src/lib/mediaProxyCore';

// Keep proxy tests offline: every test hostname resolves to a public address.
vi.mock('../../src/lib/hostResolver', () => ({
  resolveHostAddresses: vi.fn(async () => ['93.184.216.34']),
}));

// The /hls path pins connections to the validated address; keep it on the
// stubbed global fetch so these tests stay offline.
vi.mock('../../src/lib/pinnedFetch', () => ({
  fetchFromAddress: vi.fn((url: string, init: StreamRequestInit) => globalThis.fetch(url, init)),
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  delete process.env.MEDIA_PROXY_SECRET;
});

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

describe('Subtitle proxy CDN allowlist', () => {
  it('rejects hosts outside the shared poster/subtitle allowlist before fetching', async () => {
    const calls = stubFetch(() => new Response('WEBVTT', { status: 200 }));

    const res = await app.request(
      '/api/v2/hianime/vtt?url=' + encodeURIComponent('https://subs.example.com/en.vtt')
    );

    expect(res.status).toBe(400);
    expect(calls).toEqual([]);
  });

  it('fetches subtitles from an allowlisted CDN', async () => {
    const calls = stubFetch(
      () =>
        new Response('WEBVTT\n\n00:00.000 --> 00:01.000\nHi', {
          status: 200,
          headers: { 'content-type': 'text/vtt' },
        })
    );

    const res = await app.request(
      '/api/v2/hianime/vtt?url=' + encodeURIComponent('https://cdn.anipixcdn.co/en.vtt')
    );

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/vtt');
    expect(await res.text()).toContain('WEBVTT');
    expect(calls).toEqual(['https://cdn.anipixcdn.co/en.vtt']);
  });

  it('fetches Zoko subtitles from hls.dramahot.top with the Zoko Referer', async () => {
    const calls: Array<{ url: string; referer?: string }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL, init?: { headers?: Record<string, string> }) => {
        calls.push({ url: String(input), referer: init?.headers?.Referer });
        return new Response('WEBVTT\n\n00:00.000 --> 00:01.000\nZoko', {
          status: 200,
          headers: { 'content-type': 'text/vtt' },
        });
      })
    );

    const res = await app.request(
      '/api/v2/hianime/vtt?url=' +
        encodeURIComponent('https://hls.dramahot.top/subs/x4k0xis1p0xtj86t.vtt')
    );

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/vtt');
    expect(await res.text()).toContain('Zoko');
    expect(calls).toEqual([
      {
        url: 'https://hls.dramahot.top/subs/x4k0xis1p0xtj86t.vtt',
        referer: 'https://zokoanime.video/',
      },
    ]);
  });

  it('serves SSA subtitle tracks as plain text', async () => {
    stubFetch(
      () =>
        new Response('[Script Info]\n', {
          status: 200,
          headers: { 'content-type': 'text/plain' },
        })
    );

    const res = await app.request(
      '/api/v2/hianime/vtt?url=' + encodeURIComponent('https://cdn.anipixcdn.co/eng.ssa')
    );

    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/plain');
  });

  it('re-validates redirect hops against the allowlist', async () => {
    const calls = stubFetch(
      () =>
        new Response(null, {
          status: 302,
          headers: { location: 'https://subs.example.com/en.vtt' },
        })
    );

    const res = await app.request(
      '/api/v2/hianime/vtt?url=' + encodeURIComponent('https://cdn.anipixcdn.co/en.vtt')
    );

    expect(res.status).toBe(502);
    expect(calls).toEqual(['https://cdn.anipixcdn.co/en.vtt']);
  });
});

describe('CDN host rejection logging', () => {
  it.each([
    ['vtt', 'https://subs.example.com/private/en.vtt?token=super-secret', 'subs.example.com'],
    [
      'poster',
      'https://posters.example.com/private/p.jpg?token=super-secret',
      'posters.example.com',
    ],
  ])('logs only the rejected %s hostname, never the path or query', async (route, url, host) => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(Math, 'random').mockReturnValue(0);

    const res = await app.request(`/api/v2/hianime/${route}?url=` + encodeURIComponent(url));

    expect(res.status).toBe(400);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toBe(`[media-proxy] /${route} rejected host: ${host}`);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('super-secret');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('/private/');
  });

  it('applies the sampling threshold', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.1);
    const url = '/api/v2/hianime/vtt?url=' + encodeURIComponent('https://subs.example.com/en.vtt');

    expect((await app.request(url)).status).toBe(400);
    expect(warn).not.toHaveBeenCalled();

    random.mockReturnValue(0.099);
    expect((await app.request(url)).status).toBe(400);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('bounds an overlong rejected hostname in the log line', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const host = 'a'.repeat(300) + '.example.com';

    const res = await app.request(
      '/api/v2/hianime/vtt?url=' + encodeURIComponent(`https://${host}/en.vtt`)
    );

    expect(res.status).toBe(400);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toBe(`[media-proxy] /vtt rejected host: ${'a'.repeat(253)}`);
  });

  it('does not log non-host URL rejections', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(Math, 'random').mockReturnValue(0);

    for (const url of ['http://subs.example.com/en.vtt', 'not a url']) {
      const res = await app.request('/api/v2/hianime/vtt?url=' + encodeURIComponent(url));
      expect(res.status).toBe(400);
    }

    expect(warn).not.toHaveBeenCalled();
  });

  it('logs a disallowed redirect host', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(Math, 'random').mockReturnValue(0);
    stubFetch(
      () =>
        new Response(null, {
          status: 302,
          headers: { location: 'https://redirect.example.com/en.vtt' },
        })
    );

    const res = await app.request(
      '/api/v2/hianime/vtt?url=' + encodeURIComponent('https://cdn.anipixcdn.co/en.vtt')
    );

    expect(res.status).toBe(502);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toBe('[media-proxy] /vtt rejected host: redirect.example.com');
  });
});

describe('HLS upstream limits', () => {
  it('rejects an upstream segment whose declared size exceeds the byte cap', async () => {
    stubFetch(
      () =>
        new Response(new Uint8Array([1, 2, 3]), {
          status: 200,
          headers: {
            'content-type': 'video/mp2t',
            'content-length': String(MAX_HLS_SEGMENT_BYTES + 1),
          },
        })
    );

    const res = await app.request(
      '/api/v2/hianime/hls?url=' + encodeURIComponent('https://cdn.example.com/seg.ts')
    );

    expect(res.status).toBe(502);
    expect(await res.text()).toContain('too large');
  });

  it('rejects a chunked body that grows past the cap', async () => {
    const response = new Response(new Uint8Array(11));
    await expect(readBodyCapped(response, 10)).rejects.toBeInstanceOf(StreamResponseTooLargeError);
  });

  it('rejects without reading when content-length already exceeds the cap', async () => {
    const response = new Response(new Uint8Array([1]), { headers: { 'content-length': '999' } });
    await expect(readBodyCapped(response, 10)).rejects.toBeInstanceOf(StreamResponseTooLargeError);
  });

  it('applies the configured upstream timeout', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        (_input: string | URL, init?: { signal?: AbortSignal }) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () =>
              reject(new DOMException('timeout', 'TimeoutError'))
            );
          })
      )
    );

    await expect(
      fetchStreamWithRedirects('https://cdn.example.com/a.m3u8', {}, { timeoutMs: 20 })
    ).rejects.toThrow();
  });
});

describe('Browse page secret exposure', () => {
  it('does not embed MEDIA_PROXY_SECRET in page source', async () => {
    process.env.MEDIA_PROXY_SECRET = 'super-secret-browse-value';

    const res = await app.request('/browse');
    const html = await res.text();

    expect(res.status).toBe(200);
    expect(html).not.toContain('super-secret-browse-value');
    expect(html).not.toContain('POSTER_PROXY_KEY');
  });
});

describe('Cloudflare Worker media proxy parity', () => {
  it('enforces the subtitle allowlist', async () => {
    const calls = stubFetch(() => new Response('WEBVTT', { status: 200 }));

    const res = await worker.fetch(
      new Request(
        'https://media.example.workers.dev/vtt?url=' +
          encodeURIComponent('https://subs.example.com/en.vtt')
      ),
      {}
    );

    expect(res.status).toBe(400);
    expect(calls).toEqual([]);
  });

  it('allows allowlisted subtitles', async () => {
    stubFetch(
      () => new Response('WEBVTT\n', { status: 200, headers: { 'content-type': 'text/vtt' } })
    );

    const res = await worker.fetch(
      new Request(
        'https://media.example.workers.dev/vtt?url=' +
          encodeURIComponent('https://cdn.anipixcdn.co/en.vtt')
      ),
      {}
    );

    expect(res.status).toBe(200);
    expect(await res.text()).toContain('WEBVTT');
  });

  it('caps /hls responses', async () => {
    stubFetch(
      () =>
        new Response(new Uint8Array([1]), {
          status: 200,
          headers: {
            'content-type': 'video/mp2t',
            'content-length': String(MAX_HLS_SEGMENT_BYTES + 1),
          },
        })
    );

    const res = await worker.fetch(
      new Request(
        'https://media.example.workers.dev/hls?url=' +
          encodeURIComponent('https://cdn.example.com/seg.ts')
      ),
      {}
    );

    expect(res.status).toBe(502);
    expect(await res.text()).toContain('too large');
  });

  it('keeps /poster open without k so the public browse page can use it', async () => {
    stubFetch(
      () =>
        new Response(new Uint8Array([0xff, 0xd8, 0xff]), {
          status: 200,
          headers: { 'content-type': 'image/jpeg' },
        })
    );

    const res = await worker.fetch(
      new Request(
        'https://media.example.workers.dev/poster?url=' +
          encodeURIComponent('https://cdn.anipixcdn.co/p.jpg')
      ),
      { MEDIA_PROXY_SECRET: 'secret' }
    );

    expect(res.status).toBe(200);
  });

  it('still requires k for /hls when a secret is configured', async () => {
    const res = await worker.fetch(
      new Request(
        'https://media.example.workers.dev/hls?url=' +
          encodeURIComponent('https://cdn.example.com/seg.ts')
      ),
      { MEDIA_PROXY_SECRET: 'secret' }
    );

    expect(res.status).toBe(401);
  });
});

// The Worker imports the guard from src/lib/mediaProxyCore, so these pin the
// entrypoint wiring (what the Worker does with a hostile URL or redirect)
// rather than a second copy of the IP logic.
describe('Cloudflare Worker SSRF guard', () => {
  const callHls = (url: string) =>
    worker.fetch(
      new Request('https://media.example.workers.dev/hls?url=' + encodeURIComponent(url)),
      {}
    );

  it.each([
    ['hex IPv4-mapped loopback', 'https://[::ffff:7f00:1]/stream.m3u8'],
    ['hex IPv4-mapped private', 'https://[::ffff:c0a8:101]/stream.m3u8'],
    ['hex IPv4-mapped metadata', 'https://[::ffff:a9fe:a9fe]/latest/meta-data/'],
    ['dotted metadata', 'https://169.254.169.254/latest/meta-data/'],
  ])('rejects %s before any upstream fetch', async (_case, url) => {
    const calls = stubFetch(() => new Response('should not be fetched', { status: 200 }));

    const res = await callHls(url);

    expect(res.status).toBe(400);
    expect(calls).toEqual([]);
  });

  it.each([
    ['hex IPv4-mapped metadata', 'https://[::ffff:a9fe:a9fe]/latest/meta-data/'],
    ['dotted metadata', 'https://169.254.169.254/latest/meta-data/'],
    ['hex IPv4-mapped loopback', 'https://[::ffff:7f00:1]/admin'],
  ])('rejects a redirect to %s without following it', async (_case, location) => {
    const calls = stubFetch(() => new Response(null, { status: 302, headers: { location } }));

    const res = await callHls('https://cdn.example.com/master.m3u8');

    expect(res.status).toBe(502);
    expect(await res.text()).toBe('Upstream redirect not allowed');
    expect(calls).toEqual(['https://cdn.example.com/master.m3u8']);
  });
});
