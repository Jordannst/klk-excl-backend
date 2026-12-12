import { isIP } from 'node:net';
import type { Request } from 'express';
import rateLimit, { ipKeyGenerator } from 'express-rate-limit';

function authRateLimitKey(req: Request): string {
  // Keep Express's trusted peer selection. A bare IPv6 address can end in colon + digits.
  const peer = req.ip ?? '';
  if (isIP(peer)) return ipKeyGenerator(peer);

  // Azure may forward IPv4:port or [IPv6]:port. Never key on an unvalidated header value.
  const host = peer.replace(/:\d+$/, '').replace(/^\[(.+)\]$/, '$1');
  return ipKeyGenerator(isIP(host) ? host : req.socket.remoteAddress ?? 'unknown');
}

/**
 * Rate limiter for login endpoint
 * Max 20 requests per 15 minutes per IP
 */
export const loginRateLimiter = rateLimit({
  keyGenerator: authRateLimitKey,
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 20, // limit each IP to 20 requests per windowMs
  message: {
    error: 'Too many login attempts from this IP, please try again after 15 minutes.',
  },
  standardHeaders: true,
  legacyHeaders: false,
});

export const resetPasswordRateLimiter = rateLimit({
  keyGenerator: authRateLimitKey,
  windowMs: 15 * 60 * 1000,
  max: 5,
  message: {
    error: 'Terlalu banyak permintaan reset password. Coba lagi dalam 15 menit.',
  },
  standardHeaders: true,
  legacyHeaders: false,
});

/**
 * General API rate limiter
 * Max 100 requests per minute per IP
 */
export const apiRateLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 100,
  message: {
    error: 'Too many requests, please try again later.',
  },
  standardHeaders: true,
  legacyHeaders: false,
});
