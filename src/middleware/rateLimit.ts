import { Context, Next } from 'hono';
import { fail } from '../lib/response';

export interface RateLimitRecord {
  count: number;
  resetTime: number;
}

const windowMs = 60 * 1000; // 1 minute window
const defaultMax = 150; // max requests per window

/** Hard cap on tracked clients, so a request flood cannot grow memory without bound. */
export const DEFAULT_MAX_TRACKED_CLIENTS = 10_000;

/**
 * Bounded counter store keyed by client identity.
 *
 * Insertion order doubles as recency order: a full store first drops expired
 * windows, then evicts the oldest key. The previous unbounded Map was a
 * memory-exhaustion vector (one entry per spoofed client IP, forever).
 */
export class RateLimitStore {
  private readonly records = new Map<string, RateLimitRecord>();
  readonly maxEntries: number;

  constructor(maxEntries: number = DEFAULT_MAX_TRACKED_CLIENTS) {
    this.maxEntries = Math.max(1, Math.floor(maxEntries));
  }

  size(): number {
    return this.records.size;
  }

  has(key: string): boolean {
    return this.records.has(key);
  }

  clear(): void {
    this.records.clear();
  }

  /** Drop windows that have already reset. */
  sweep(now: number = Date.now()): void {
    for (const [key, record] of this.records) {
      if (record.resetTime <= now) this.records.delete(key);
    }
  }

  /** Count one request for `key`, starting a new window when needed. */
  hit(key: string, now: number, winMs: number): RateLimitRecord {
    let record = this.records.get(key);
    if (!record || record.resetTime <= now) {
      record = { count: 0, resetTime: now + winMs };
      // Re-insert so the most recently seen key stays last in Map order.
      this.records.delete(key);
      this.records.set(key, record);
    }
    record.count += 1;
    if (this.records.size > this.maxEntries) this.evict(now);
    return record;
  }

  private evict(now: number): void {
    this.sweep(now);
    while (this.records.size > this.maxEntries) {
      const oldest = this.records.keys().next();
      if (oldest.done) return;
      this.records.delete(oldest.value);
    }
  }
}

const store = new RateLimitStore();

// Clean up stale entries every 2 minutes
setInterval(() => store.sweep(), 2 * 60 * 1000).unref?.();

/**
 * Header the fronting platform overwrites with the real peer address.
 *
 * Vercel overwrites `x-forwarded-for` from the TCP peer and exposes the same
 * value as `x-vercel-forwarded-for`, so a caller cannot choose it. Every other
 * deployment must opt in explicitly, and only when its proxy overwrites the
 * header, e.g. `cf-connecting-ip` behind Cloudflare.
 */
function trustedIpHeader(): string | null {
  const configured = (process.env.TRUSTED_CLIENT_IP_HEADER || '').trim().toLowerCase();
  if (configured) {
    return /^[a-z0-9-]{1,64}$/.test(configured) ? configured : null;
  }
  if (process.env.VERCEL) return 'x-vercel-forwarded-for';
  return null;
}

/**
 * What each adapter passes as Hono's env.
 *
 * `Bun.serve({ fetch: app.fetch })` passes its Server, which resolves the peer
 * from the request; `getRequestListener` from @hono/node-server passes the
 * Node request/response pair. Some adapters nest those under `server`.
 */
interface ConnBindings {
  requestIP?: (request: Request) => { address?: string } | null;
  incoming?: { socket?: { remoteAddress?: string } };
  server?: ConnBindings;
}

/** Socket address behind one adapter's bindings, or null when it exposes none. */
function peerAddress(bindings: ConnBindings | undefined, request: Request): string | null {
  if (typeof bindings?.requestIP === 'function') {
    try {
      const address = bindings.requestIP(request)?.address;
      if (address) return address;
    } catch {
      // Bun returns null for a closed socket; never fail the request if an
      // adapter throws instead.
    }
  }
  return bindings?.incoming?.socket?.remoteAddress ?? null;
}

/**
 * Peer address of the connection the request arrived on.
 *
 * Edge runtimes expose neither shape and have no connection address, so they
 * rely on the trusted header instead.
 */
function connectionAddress(c: Context): string | null {
  const env = c.env as ConnBindings | undefined;
  return peerAddress(env, c.req.raw) ?? peerAddress(env?.server, c.req.raw);
}

/**
 * Client identity for rate limiting.
 *
 * `cf-connecting-ip`, `x-real-ip`, and `x-forwarded-for` are NOT read by
 * default: any client can set them, and rotating them bypassed the limiter
 * entirely. Only a header the edge overwrites is trusted; otherwise the key
 * comes from the TCP peer. That is accurate for direct connections and
 * collapses to the proxy address behind an unconfigured reverse proxy, which
 * is why proxied setups opt in to a header above.
 */
export function getClientIp(c: Context): string {
  const header = trustedIpHeader();
  if (header) {
    // Forwarded-style headers may carry a chain; the edge writes the peer first.
    const first = c.req.header(header)?.split(',')[0]?.trim();
    if (first) return first;
  }

  return connectionAddress(c) ?? 'anonymous';
}

/**
 * Sliding window rate limiter for API endpoints to prevent scraper abuse and DoS.
 */
export function rateLimiter(
  options: { max?: number; windowMs?: number; store?: RateLimitStore } = {}
) {
  const envLimit = Number(process.env.RATE_LIMIT_PER_MINUTE);
  const max = options.max ?? (Number.isFinite(envLimit) && envLimit > 0 ? envLimit : defaultMax);
  const winMs = options.windowMs ?? windowMs;
  const limiterStore = options.store ?? store;

  return async function rateLimitMiddleware(c: Context, next: Next) {
    const ip = getClientIp(c);
    const now = Date.now();

    const record = limiterStore.hit(ip, now, winMs);

    const remaining = Math.max(0, max - record.count);
    const resetSeconds = Math.ceil((record.resetTime - now) / 1000);

    c.header('X-RateLimit-Limit', String(max));
    c.header('X-RateLimit-Remaining', String(remaining));
    c.header('X-RateLimit-Reset', String(resetSeconds));

    if (record.count > max) {
      c.header('Retry-After', String(resetSeconds));
      return fail(c, 'Too many requests, please try again later', 429);
    }

    await next();
  };
}
