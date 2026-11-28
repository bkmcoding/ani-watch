import { lookup } from 'node:dns/promises';

/**
 * Resolve a hostname to every address the Node runtime would try.
 *
 * Node-only: the Cloudflare Worker bundle must not pull in node:dns. That
 * runtime relies on the platform refusing fetches to private destinations.
 */
export async function resolveHostAddresses(hostname: string): Promise<string[]> {
  const answers = await lookup(hostname, { all: true, verbatim: true });
  return answers.map(answer => answer.address);
}
