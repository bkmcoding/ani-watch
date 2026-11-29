import { request as httpsRequest } from 'node:https';
import { Readable } from 'node:stream';
import type { StreamRequestInit } from './mediaProxyCore';

/**
 * Fetch an https URL by connecting to `address` instead of resolving the
 * hostname again.
 *
 * `https.request` is given the original URL (so the Host header and TLS SNI
 * stay the hostname) plus a `lookup` override that always returns the address
 * validation approved. That closes the resolve-then-fetch DNS rebinding window.
 *
 * `accept-encoding: identity` is forced because Node's https client, unlike
 * fetch, does not transparently decompress responses.
 */
export async function fetchFromAddress(
  url: string,
  init: StreamRequestInit,
  address: string
): Promise<Response> {
  const target = new URL(url);
  const family = address.includes(':') ? 6 : 4;

  return new Promise<Response>((resolve, reject) => {
    const req = httpsRequest(
      target,
      {
        method: init.method ?? 'GET',
        headers: {
          ...((init.headers as Record<string, string> | undefined) ?? {}),
          'accept-encoding': 'identity',
        },
        signal: init.signal ?? undefined,
        lookup: (_hostname, lookupOptions, callback) => {
          // Node's happy-eyeballs path asks for every address (`all: true`);
          // still answer with only the approved one, never a fresh lookup.
          if ((lookupOptions as { all?: boolean } | undefined)?.all) {
            callback(null, [{ address, family }]);
          } else {
            callback(null, address, family);
          }
        },
      },
      res => {
        const headers = new Headers();
        for (const [key, value] of Object.entries(res.headers)) {
          if (Array.isArray(value)) for (const item of value) headers.append(key, item);
          else if (value !== undefined) headers.set(key, value);
        }

        const upstreamStatus = res.statusCode;
        const status =
          upstreamStatus && upstreamStatus >= 200 && upstreamStatus <= 599 ? upstreamStatus : 502;
        const nullBody = status === 204 || status === 205 || status === 304;
        if (nullBody) res.resume();

        try {
          resolve(
            new Response(nullBody ? null : (Readable.toWeb(res) as unknown as ReadableStream), {
              status,
              headers,
            })
          );
        } catch (error) {
          reject(error);
        }
      }
    );
    req.on('error', reject);
    req.end();
  });
}
