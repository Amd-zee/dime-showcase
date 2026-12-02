import { createHmac, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import type { Request } from 'express';
import { ApiError } from './auth.js';

// Only the Pages Function possesses this key. Railway's peer address is the
// Cloudflare egress address, not the browser's address; never trust a bare CF header.
export function verifiedWebClient(req: Request, secret: string, now = Date.now()): string {
  const names = ['x-dime-client-ip', 'x-dime-proxy-time', 'x-dime-proxy-signature'];
  const values = names.map(name => req.headers[name]);
  if (!names.every(name => req.rawHeaders.filter((v, i) => i % 2 === 0 && v.toLowerCase() === name).length === 1) ||
      !values.every(value => typeof value === 'string')) throw new ApiError(403, 'PROXY_REQUIRED', 'Verified web proxy required');
  const [ip, time, signature] = values as string[];
  if (!isIP(ip!) || !/^\d{13}$/.test(time!) || Math.abs(now - Number(time)) > 30000 || !/^[a-f0-9]{64}$/.test(signature!))
    throw new ApiError(403, 'PROXY_REQUIRED', 'Verified web proxy required');
  const payload = JSON.stringify([time, req.method, req.originalUrl, ip, req.get('Origin') ?? '']);
  const expected = createHmac('sha256', secret).update(payload).digest();
  if (!timingSafeEqual(expected, Buffer.from(signature!, 'hex'))) throw new ApiError(403, 'PROXY_REQUIRED', 'Verified web proxy required');
  return ip!;
}
