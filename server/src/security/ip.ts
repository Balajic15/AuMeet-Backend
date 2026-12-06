/*
 * Who is asking, as far as the network says.
 *
 * The client address comes from Express (`req.ip`), which reads X-Forwarded-For only through the proxies the app
 * explicitly trusts (app.ts: TRUSTED_PROXIES – by network, so a client that reaches nginx directly cannot spoof it).
 *
 * IPv6: one subscriber usually holds a whole /64, so limits apply per /64 – otherwise one machine could rotate
 * through billions of addresses. IPv4-mapped IPv6 (::ffff:1.2.3.4) is treated as the IPv4 address.
 */
import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import type { Request } from 'express';

/** Expand an IPv6 address to its 8 groups (no validation beyond isIP). */
function groups6(ip: string): string[] {
  const [head, tail] = ip.split('::') as [string, string | undefined];
  const h = head ? head.split(':') : [];
  const t = tail ? tail.split(':') : [];
  // An embedded IPv4 tail (::ffff:1.2.3.4) counts as two groups.
  const expandV4 = (parts: string[]) =>
    parts.flatMap((p) => {
      if (!p.includes('.')) return [p];
      const [a, b, c, d] = p.split('.').map(Number) as [number, number, number, number];
      return [((a << 8) | b).toString(16), ((c << 8) | d).toString(16)];
    });
  const hh = expandV4(h);
  const tt = expandV4(t);
  const fill = tail === undefined ? [] : Array(Math.max(0, 8 - hh.length - tt.length)).fill('0');
  return [...hh, ...fill, ...tt].map((g) => g.toLowerCase().padStart(4, '0'));
}

/** The canonical address: IPv4 as is, IPv4-mapped IPv6 as IPv4, IPv6 fully expanded; null when not an address. */
export function normalizeIp(raw: string | undefined | null): string | null {
  if (!raw) return null;
  const ip = raw.trim().replace(/^\[|\]$/g, '').replace(/%.*$/, '');
  const v = isIP(ip);
  if (v === 4) return ip;
  if (v !== 6) return null;
  const g = groups6(ip);
  if (g.slice(0, 5).every((x) => x === '0000') && g[5] === 'ffff') {
    const n = (parseInt(g[6]!, 16) << 16) | parseInt(g[7]!, 16);
    return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
  }
  return g.join(':');
}

/** The unit limits and bans apply to: an IPv4 address, or an IPv6 /64. */
export function ipSubject(raw: string | undefined | null): string {
  const ip = normalizeIp(raw);
  if (!ip) return 'unknown';
  return ip.includes(':') ? `${ip.split(':').slice(0, 4).join(':')}::/64` : ip;
}

/** A wider network, for binding a grant to where it was issued: IPv4 /16, IPv6 /48. */
export function networkOf(raw: string | undefined | null): string {
  const ip = normalizeIp(raw);
  if (!ip) return 'unknown';
  return ip.includes(':') ? `${ip.split(':').slice(0, 3).join(':')}::/48` : `${ip.split('.').slice(0, 2).join('.')}.0.0/16`;
}

export const clientIp = (req: Request): string => ipSubject(req.ip ?? req.socket.remoteAddress);

const h = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 24);

/** The browser, as far as its headers tell (no cookies: clearing them or a private window changes nothing). */
export const browserOf = (req: Request): string => h(`${req.get('user-agent') ?? ''}|${req.get('accept-language') ?? ''}`);

/** One device: its network and its browser. */
export const deviceOf = (req: Request): string => h(`${clientIp(req)}|${browserOf(req)}`);

/**
 * `trust proxy` for Express: the networks the app accepts X-Forwarded-For from. TRUSTED_PROXIES is a comma-separated
 * list of addresses, subnets (CIDR) or Express's names (loopback, linklocal, uniquelocal). Without it, the older
 * TRUST_PROXY hop count is used.
 */
export function trustedProxies(env: NodeJS.ProcessEnv = process.env): string[] | number {
  const v = (env['TRUSTED_PROXIES'] ?? '').split(',').map((x) => x.trim()).filter(Boolean);
  if (v.length) return v;
  return Number(env['TRUST_PROXY'] ?? 1);
}
