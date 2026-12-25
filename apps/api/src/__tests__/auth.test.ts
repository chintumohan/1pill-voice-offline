import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp, type AppInstance } from '../app';
import { hashPin, verifyPin } from '../auth';

const instances: AppInstance[] = [];

function makeApp(): AppInstance {
  const instance = createApp({ dbPath: ':memory:' });
  instances.push(instance);
  return instance;
}

afterEach(() => {
  while (instances.length > 0) {
    instances.pop()!.close();
  }
});

describe('Salted scrypt PIN auth & Express bearer token middleware', () => {
  it('hashes PINs with unique per-call random salts and verifies via timingSafeEqual', () => {
    const h1 = hashPin('1234');
    const h2 = hashPin('1234');

    expect(h1).not.toBe('1234');
    expect(h1).not.toBe(h2);
    expect(h1).toMatch(/^scrypt:16384:8:1:[0-9a-f]{32}:[0-9a-f]{128}$/);
    expect(verifyPin('1234', h1)).toBe(true);
    expect(verifyPin('1234', h2)).toBe(true);
    expect(verifyPin('0000', h1)).toBe(false);
    expect(verifyPin('', h1)).toBe(false);
    expect(verifyPin('1234', 'plaintext')).toBe(false);
  });

  it('allows unauthenticated GET /api/health and enforces 401 on protected routes', async () => {
    const { app } = makeApp();

    const health = await request(app).get('/api/health');
    expect(health.status).toBe(200);
    expect(health.body).toMatchObject({
      ok: true,
      status: 'ok',
      db: 'connected',
      seeded: true,
    });

    const meds = await request(app).get('/api/medicines');
    expect(meds.status).toBe(401);

    const draft = await request(app).get('/api/bills/draft');
    expect(draft.status).toBe(401);

    const me = await request(app).get('/api/auth/me');
    expect(me.status).toBe(401);

    const settings = await request(app).get('/api/settings');
    expect(settings.status).toBe(401);
  });

  it('authenticates admin/1234, rejects invalid/empty PINs with 401, and revokes token on logout', async () => {
    const { app } = makeApp();

    const missingPin = await request(app).post('/api/auth/login').send({});
    expect(missingPin.status).toBe(400);

    const emptyPin = await request(app).post('/api/auth/login').send({ pin: '' });
    expect(emptyPin.status).toBe(401);

    const wrongPin = await request(app)
      .post('/api/auth/login')
      .send({ username: 'admin', pin: '9999' });
    expect(wrongPin.status).toBe(401);

    const unknownUser = await request(app)
      .post('/api/auth/login')
      .send({ username: 'nobody', pin: '1234' });
    expect(unknownUser.status).toBe(401);

    const loginOk = await request(app)
      .post('/api/auth/login')
      .send({ username: 'admin', pin: '1234' });
    expect(loginOk.status).toBe(200);
    expect(typeof loginOk.body.token).toBe('string');
    expect(loginOk.body.user).toMatchObject({
      username: 'admin',
      role: 'ADMIN',
    });

    const token = loginOk.body.token as string;

    const meOk = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${token}`);
    expect(meOk.status).toBe(200);
    expect(meOk.body.user.username).toBe('admin');

    const logoutRes = await request(app)
      .post('/api/auth/logout')
      .set('Authorization', `Bearer ${token}`);
    expect(logoutRes.status).toBe(200);
    expect(logoutRes.body).toEqual({ ok: true });

    const meAfterLogout = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${token}`);
    expect(meAfterLogout.status).toBe(401);

    const medsAfterLogout = await request(app)
      .get('/api/medicines')
      .set('Authorization', `Bearer ${token}`);
    expect(medsAfterLogout.status).toBe(401);
  });
});
