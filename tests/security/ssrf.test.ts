import { describe, expect, it } from 'vitest';
import {
  assertAllowedStreamUrl,
  resolveAllowedStreamTarget,
  isAllowedCdnHost,
  isAllowedStreamHost,
  refererForStreamUrl,
} from '../../src/lib/mediaProxyCore';

describe('SSRF Protection & Host Validation', () => {
  describe('isAllowedStreamHost', () => {
    it('blocks IPv4 loopback addresses', () => {
      expect(isAllowedStreamHost('127.0.0.1')).toBe(false);
      expect(isAllowedStreamHost('127.0.0.2')).toBe(false);
      expect(isAllowedStreamHost('127.255.255.255')).toBe(false);
    });

    it('blocks RFC 1918 private IPv4 networks', () => {
      expect(isAllowedStreamHost('10.0.0.1')).toBe(false);
      expect(isAllowedStreamHost('10.255.255.255')).toBe(false);
      expect(isAllowedStreamHost('172.16.0.1')).toBe(false);
      expect(isAllowedStreamHost('172.20.10.5')).toBe(false);
      expect(isAllowedStreamHost('172.31.255.255')).toBe(false);
      expect(isAllowedStreamHost('192.168.0.1')).toBe(false);
      expect(isAllowedStreamHost('192.168.1.100')).toBe(false);
    });

    it('blocks link-local and cloud metadata endpoints', () => {
      expect(isAllowedStreamHost('169.254.169.254')).toBe(false);
      expect(isAllowedStreamHost('169.254.170.2')).toBe(false);
      expect(isAllowedStreamHost('100.100.100.200')).toBe(false);
      expect(isAllowedStreamHost('metadata.google.internal')).toBe(false);
      expect(isAllowedStreamHost('instance-data')).toBe(false);
    });

    it('blocks carrier-grade NAT (100.64.0.0/10)', () => {
      expect(isAllowedStreamHost('100.64.0.1')).toBe(false);
      expect(isAllowedStreamHost('100.127.255.255')).toBe(false);
    });

    it('blocks integer, hex, and octal IP obfuscations', () => {
      expect(isAllowedStreamHost('2130706433')).toBe(false);
      expect(isAllowedStreamHost('0x7f000001')).toBe(false);
      expect(isAllowedStreamHost('0177.0.0.1')).toBe(false);
      expect(isAllowedStreamHost('0177.0000.0000.0001')).toBe(false);
    });

    it('blocks single-label internal hostnames', () => {
      expect(isAllowedStreamHost('localhost')).toBe(false);
      expect(isAllowedStreamHost('redis')).toBe(false);
      expect(isAllowedStreamHost('database')).toBe(false);
      expect(isAllowedStreamHost('internal-service')).toBe(false);
    });

    it('blocks internal TLDs and known DNS-rebinding services', () => {
      expect(isAllowedStreamHost('app.local')).toBe(false);
      expect(isAllowedStreamHost('backend.internal')).toBe(false);
      expect(isAllowedStreamHost('hidden.onion')).toBe(false);
      expect(isAllowedStreamHost('127.0.0.1.nip.io')).toBe(false);
      expect(isAllowedStreamHost('spoof.sslip.io')).toBe(false);
      expect(isAllowedStreamHost('app.localtest.me')).toBe(false);
    });

    it('blocks trailing-dot FQDN forms of internal and rebinding hosts', () => {
      // A trailing dot is a valid FQDN and resolves identically, so it must not
      // skip the suffix/IP checks (e.g. 127.0.0.1.sslip.io resolves to loopback).
      expect(isAllowedStreamHost('127.0.0.1.sslip.io.')).toBe(false);
      expect(isAllowedStreamHost('10.0.0.1.nip.io.')).toBe(false);
      expect(isAllowedStreamHost('foo.local.')).toBe(false);
      expect(isAllowedStreamHost('localhost.')).toBe(false);
      expect(isAllowedStreamHost('127.0.0.1.')).toBe(false);
      expect(isAllowedStreamHost('169.254.169.254.')).toBe(false);
      expect(isAllowedStreamHost('metadata.google.internal.')).toBe(false);
      expect(isAllowedStreamHost('x.localtest.me.')).toBe(false);
      // Normalization must not over-block a legitimate public CDN.
      expect(isAllowedStreamHost('megaplay.buzz.')).toBe(true);
    });

    it('rejects parsed trailing-dot FQDNs through the /hls guard', () => {
      const targets = [
        'https://127.0.0.1.sslip.io./stream.m3u8',
        'https://10.0.0.1.nip.io./stream.m3u8',
        'https://foo.local./stream.m3u8',
        'https://localhost./stream.m3u8',
      ];
      for (const url of targets) {
        expect(() => assertAllowedStreamUrl(url)).toThrow(/host not allowed/);
      }
    });

    it('blocks IPv6 loopback, unspecified, and private ranges', () => {
      expect(isAllowedStreamHost('::1')).toBe(false);
      expect(isAllowedStreamHost('[::1]')).toBe(false);
      expect(isAllowedStreamHost('::')).toBe(false);
      expect(isAllowedStreamHost('[fe80::1]')).toBe(false);
      expect(isAllowedStreamHost('[fc00::1]')).toBe(false);
      expect(isAllowedStreamHost('::ffff:127.0.0.1')).toBe(false);
      expect(isAllowedStreamHost('[::ffff:127.0.0.1]')).toBe(false);
      expect(isAllowedStreamHost('::ffff:169.254.169.254')).toBe(false);
      expect(isAllowedStreamHost('::ffff:10.0.0.1')).toBe(false);
    });

    it('blocks IPv4-mapped IPv6 hosts written as hex hextets', () => {
      // new URL() normalises these: ::ffff:127.0.0.1 becomes ::ffff:7f00:1
      expect(isAllowedStreamHost('::ffff:7f00:1')).toBe(false);
      expect(isAllowedStreamHost('[::ffff:7f00:1]')).toBe(false);
      expect(isAllowedStreamHost('[::ffff:a9fe:a9fe]')).toBe(false);
      expect(isAllowedStreamHost('::ffff:a9fe:a9fe')).toBe(false);
      expect(isAllowedStreamHost('[::ffff:c0a8:101]')).toBe(false); // 192.168.1.1
      expect(isAllowedStreamHost('[::ffff:a00:1]')).toBe(false); // 10.0.0.1
      expect(isAllowedStreamHost('[::ffff:6440:1]')).toBe(false); // 100.64.0.1 CGNAT
      expect(isAllowedStreamHost('0:0:0:0:0:ffff:169.254.169.254')).toBe(false);
    });

    it('blocks IPv4-compatible, NAT64 and 6to4 tunnelled private addresses', () => {
      expect(isAllowedStreamHost('[::7f00:1]')).toBe(false); // ::127.0.0.1
      expect(isAllowedStreamHost('[64:ff9b::a9fe:a9fe]')).toBe(false); // NAT64 → 169.254.169.254
      expect(isAllowedStreamHost('[2002:a9fe:a9fe::1]')).toBe(false); // 6to4 → 169.254.169.254
    });

    it('rejects malformed IPv6 literals instead of allowing them', () => {
      expect(isAllowedStreamHost('::1:2:3:4:5:6:7:8')).toBe(false);
      expect(isAllowedStreamHost('1:2:3:4:5:6:7:8:9')).toBe(false);
      expect(isAllowedStreamHost('::ffff:999.0.0.1')).toBe(false);
    });

    it('still permits public IPv4-mapped IPv6 hosts', () => {
      expect(isAllowedStreamHost('::ffff:8.8.8.8')).toBe(true);
      expect(isAllowedStreamHost('[::ffff:808:808]')).toBe(true);
    });

    it('permits legitimate external streaming CDNs', () => {
      expect(isAllowedStreamHost('megaplay.buzz')).toBe(true);
      expect(isAllowedStreamHost('cdn.megaplay.buzz')).toBe(true);
      expect(isAllowedStreamHost('zokoanime.video')).toBe(true);
      expect(isAllowedStreamHost('streaming.zokoanime.video')).toBe(true);
      expect(isAllowedStreamHost('cdn.broforgotsave.online')).toBe(true);
      expect(isAllowedStreamHost('video-cdn.bunnycdn.ru')).toBe(true);
    });
  });

  describe('resolveAllowedStreamTarget', () => {
    it('rejects a hostname whose DNS answer is private', async () => {
      await expect(
        resolveAllowedStreamTarget('https://internal.example.com/stream.m3u8', async () => [
          '10.0.0.5',
        ])
      ).rejects.toThrow(/private or reserved/);
    });

    it('rejects a hostname when any DNS answer is private', async () => {
      await expect(
        resolveAllowedStreamTarget('https://mixed.example.com/stream.m3u8', async () => [
          '93.184.216.34',
          '127.0.0.1',
        ])
      ).rejects.toThrow(/private or reserved/);
    });

    it('rejects IPv4-mapped IPv6 answers', async () => {
      await expect(
        resolveAllowedStreamTarget('https://mapped.example.com/stream.m3u8', async () => [
          '::ffff:7f00:1',
        ])
      ).rejects.toThrow(/private or reserved/);
    });

    it('rejects a hostname with no DNS answers', async () => {
      await expect(
        resolveAllowedStreamTarget('https://empty.example.com/stream.m3u8', async () => [])
      ).rejects.toThrow(/did not resolve/);
    });

    it('accepts a hostname that resolves only to public addresses', async () => {
      const target = await resolveAllowedStreamTarget(
        'https://cdn.example.com/stream.m3u8',
        async () => ['93.184.216.34', '2606:2800:220:1:248:1893:25c8:1946']
      );
      expect(target.url.hostname).toBe('cdn.example.com');
      expect(target.address).toBe('93.184.216.34');
    });
  });

  describe('isAllowedCdnHost', () => {
    it('allows legitimate poster CDNs and subdomains', () => {
      expect(isAllowedCdnHost('anipixcdn.co')).toBe(true);
      expect(isAllowedCdnHost('img.anipixcdn.co')).toBe(true);
      expect(isAllowedCdnHost('cdn1.anipixcdn.co')).toBe(true);
      expect(isAllowedCdnHost('wsrv.nl')).toBe(true);
      expect(isAllowedCdnHost('images.wsrv.nl')).toBe(true);
      expect(isAllowedCdnHost('weserv.nl')).toBe(true);
      expect(isAllowedCdnHost('hianime.lu')).toBe(true);
      expect(isAllowedCdnHost('nilic.distantdaydreams.org')).toBe(true);
      expect(isAllowedCdnHost('hls.dramahot.top')).toBe(true);
    });

    it('selects the Referer the CDN host expects', () => {
      expect(refererForStreamUrl('https://hls.dramahot.top/subs/en.vtt')).toBe(
        'https://zokoanime.video/'
      );
      expect(refererForStreamUrl('https://cdn.zokoanime.video/stream.m3u8')).toBe(
        'https://zokoanime.video/'
      );
      expect(refererForStreamUrl('https://nilic.distantdaydreams.org/en.vtt')).toBe(
        'https://megaplay.buzz/'
      );
      expect(refererForStreamUrl('https://dramahot.top.attacker.com/en.vtt')).toBe(
        'https://megaplay.buzz/'
      );
    });

    it('rejects substring domain spoofing attacks', () => {
      expect(isAllowedCdnHost('attacker-anipixcdn.co')).toBe(false);
      expect(isAllowedCdnHost('anipix.attacker.com')).toBe(false);
      expect(isAllowedCdnHost('noitatnemucod.fake.com')).toBe(false);
      expect(isAllowedCdnHost('evil-wsrv.nl.attacker.com')).toBe(false);
      expect(isAllowedCdnHost('evildramahot.top')).toBe(false);
      expect(isAllowedCdnHost('dramahot.top.attacker.com')).toBe(false);
      expect(isAllowedCdnHost('evildistantdaydreams.org')).toBe(false);
      expect(isAllowedCdnHost('127.0.0.1')).toBe(false);
      expect(isAllowedCdnHost('localhost')).toBe(false);
    });
  });
});
