import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import express, { type Request, type Response } from 'express';
import { loginRateLimiter, resetPasswordRateLimiter } from '../middleware/rateLimit';

async function checkAuthRateLimits() {
  const app = express();
  app.set('trust proxy', 1);
  app.post('/reset-password', resetPasswordRateLimiter, (_req, res) => res.sendStatus(204));
  app.post('/login', loginRateLimiter, (_req, res) => res.sendStatus(204));
  const server = app.listen(0, '127.0.0.1');
  try {
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const post = (forwardedFor: string, path = '/reset-password') =>
      fetch(`http://127.0.0.1:${address.port}${path}`, {
        method: 'POST', headers: { 'X-Forwarded-For': forwardedFor },
      });

    // Only the last hop is trusted. Neither a changing prefix nor the source port changes the peer.
    const statuses = [];
    for (let i = 1; i <= 6; i++) {
      const response = await post(`192.0.2.${i}, 198.51.100.7:${40000 + i}`);
      statuses.push(response.status);
    }
    assert.deepEqual(statuses, [204, 204, 204, 204, 204, 429]);
    assert.equal((await post('198.51.100.8:40006')).status, 204);
    assert.equal((await post('198.51.100.7:41001', '/login')).headers.get('RateLimit-Remaining'), '19');
    assert.equal((await post('198.51.100.7:41002', '/login')).headers.get('RateLimit-Remaining'), '18');
    assert.equal((await post('::1')).headers.get('RateLimit-Remaining'), '4');
    assert.equal((await post('[::1]:42000')).headers.get('RateLimit-Remaining'), '3');
    assert.equal((await post('2001:db8::1')).headers.get('RateLimit-Remaining'), '4');
    assert.equal((await post('2001:db8::2')).headers.get('RateLimit-Remaining'), '3');
    console.log('Auth rate limit checks passed', statuses);
  } finally {
    server.close();
  }
}

async function main() {
  process.env.NODE_ENV = 'test';
  process.env.JWT_SECRET = randomUUID();
  process.env.PW_RESET_KEY = randomUUID();
  delete process.env.ADMIN_USERNAME;

  const { hashPassword, verifyPassword, LOCKOUT_CONFIG } = await import('../utils/auth');
  let user = {
    id: 1,
    username: 'admin',
    password: await hashPassword(randomUUID()),
    lockedUntil: new Date(Date.now() + 60_000) as Date | null,
    failedAttempts: LOCKOUT_CONFIG.maxAttempts,
  };
  let writes = 0;
  const users = {
    async findUnique({ where }: { where: { username: string } }) {
      return where.username === user.username ? { ...user } : null;
    },
    async update({ where, data }: { where: { id: number }; data: Partial<typeof user> }) {
      assert.equal(where.id, user.id);
      writes++;
      user = { ...user, ...data };
      return user;
    },
  };

  // Install the in-memory singleton before importing the routes. No DB or HTTP server.
  Object.assign(globalThis, { prisma: { user: users } });
  const { default: router } = await import('../routes/auth');
  async function submit(path: string, body: object) {
    const route = router.stack.find(layer => layer.route?.path === path)?.route;
    const handler = route?.stack[route.stack.length - 1].handle;
    assert.ok(handler);
    let status = 200;
    let result: { lockedUntil?: Date; attemptsRemaining?: number; username?: string } = {};
    const response = {
      status(code: number) { status = code; return this; },
      json(value: typeof result) { result = value; },
    };
    await handler({ body } as Request, response as unknown as Response, assert.fail);
    return { status, ...result };
  }

  const reset = { secretKey: process.env.PW_RESET_KEY, newPassword: randomUUID() };
  assert.equal((await submit('/reset-password', reset)).status, 400);
  assert.equal((await submit('/reset-password', { ...reset, confirmed: 'true' })).status, 400);
  const confirmed = { ...reset, confirmed: true };
  assert.equal((await submit('/reset-password', { ...confirmed, secretKey: randomUUID() })).status, 403);
  assert.equal((await submit('/reset-password', { ...confirmed, newPassword: '' })).status, 400);
  assert.equal(writes, 0);
  assert.ok(user.lockedUntil);
  assert.equal((await submit('/reset-password', confirmed)).username, 'admin');
  assert.equal(writes, 1);
  assert.ok(await verifyPassword(confirmed.newPassword, user.password));
  assert.equal(user.failedAttempts, 0);
  assert.equal(user.lockedUntil, null);

  process.env.ADMIN_USERNAME = 'custom-admin';
  assert.equal((await submit('/reset-password', confirmed)).status, 404);
  assert.equal(writes, 1);
  user.username = process.env.ADMIN_USERNAME;
  assert.equal((await submit('/reset-password', confirmed)).username, user.username);
  assert.equal(writes, 2);

  user.failedAttempts = LOCKOUT_CONFIG.maxAttempts - 2;
  const invalid = { username: user.username, password: randomUUID() };
  assert.deepEqual(
    await submit('/login', invalid).then(({ status, attemptsRemaining }) => ({ status, attemptsRemaining })),
    { status: 401, attemptsRemaining: 1 },
  );
  const before = Date.now();
  const locked = await submit('/login', invalid);
  assert.equal(locked.status, 423);
  assert.equal(locked.attemptsRemaining, 0);
  assert.ok(locked.lockedUntil && locked.lockedUntil.getTime() >= before + LOCKOUT_CONFIG.lockoutDuration);
  assert.equal((await submit('/login', invalid)).lockedUntil, locked.lockedUntil);
  user.lockedUntil = new Date(0);
  const expired = await submit('/login', invalid);
  assert.equal(expired.status, 401);
  assert.equal(expired.attemptsRemaining, LOCKOUT_CONFIG.maxAttempts - 1);
  assert.equal(user.lockedUntil, null);
  console.log('Password reset and lockout checks passed');
  await checkAuthRateLimits();
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
