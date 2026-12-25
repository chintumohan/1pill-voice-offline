import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import {
  calculateCutStripPricing,
  fromPaise,
  round2,
  selectFefoBatch,
  toPaise,
  type MedicineWithStockDto,
} from '@1pill/shared';
import { createApp, type AppInstance } from '../app';
import { createTokenService, hashPin, verifyPin } from '../auth';
import { initSchema, openDatabase, resolveDbPath, seedDatabase } from '../db';
import { startServer } from '../index';

const instances: AppInstance[] = [];
const tempDirs: string[] = [];

function makeTempDir(prefix = '1pill-t5-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function setupAuthedApp(asOfDate = '2026-12-23') {
  const instance = createApp({ dbPath: ':memory:', getToday: () => asOfDate });
  instances.push(instance);
  const loginRes = await request(instance.app)
    .post('/api/auth/login')
    .send({ username: 'admin', pin: '1234' });
  return { ...instance, token: loginRes.body.token as string };
}

afterEach(() => {
  delete process.env.DB_PATH;
  delete process.env.ONEPILL_DATA_DIR;
  delete process.env.DATA_DIR;
  delete process.env.HOST;
  delete process.env.PORT;
  while (instances.length > 0) {
    instances.pop()!.close();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Tier 5 White-Box Adversarial — @1pill/shared Math & FEFO', () => {
  it('handles negative zero, 0 MRP, 100% GST, round2 >= 10000 precision, and rejects unsafe/non-finite inputs', () => {
    expect(Object.is(round2(-0.001), -0)).toBe(false);
    expect(round2(-0.001)).toBe(0);
    expect(Object.is(toPaise(-0.001), -0)).toBe(false);
    expect(toPaise(-12.34)).toBe(-1234);
    expect(fromPaise(-1234)).toBe(-12.34);

    // BUG-04: half-up rounding precision >= 10000
    expect(round2(10000.005)).toBe(10000.01);
    expect(round2(12345.675)).toBe(12345.68);
    expect(toPaise(10000.005)).toBe(1000001);

    const freeItem = calculateCutStripPricing({
      qty: 2,
      unitType: 'STRIP',
      packSize: 10,
      stripMrp: 0,
      gstPercent: 12,
    });
    expect(freeItem.lineTotal).toBe(0);
    expect(freeItem.taxAmount).toBe(0);

    const fullGst = calculateCutStripPricing({
      qty: 1,
      unitType: 'STRIP',
      packSize: 10,
      stripMrp: 200,
      gstPercent: 100,
    });
    expect(fullGst.taxableAmount).toBe(100);
    expect(fullGst.taxAmount).toBe(100);

    expect(() =>
      calculateCutStripPricing({
        qty: 1,
        unitType: 'TABLET',
        packSize: 10,
        stripMrp: Number.NaN,
        gstPercent: 12,
      }),
    ).toThrow(/stripMrp/i);
    expect(() =>
      calculateCutStripPricing({
        qty: 1,
        unitType: 'TABLET',
        packSize: 10,
        stripMrp: 10,
        gstPercent: Number.POSITIVE_INFINITY,
      }),
    ).toThrow(/gstPercent/i);

    // BUG-04: unsafe integer qty and packSize rejected
    expect(() =>
      calculateCutStripPricing({
        qty: 1e20,
        unitType: 'STRIP',
        packSize: 15,
        stripMrp: 33.6,
        gstPercent: 12,
      }),
    ).toThrow(/qty/i);

    expect(() =>
      calculateCutStripPricing({
        qty: 10,
        unitType: 'STRIP',
        packSize: Number.MAX_SAFE_INTEGER,
        stripMrp: 33.6,
        gstPercent: 12,
      }),
    ).toThrow(/qty/i);

    expect(() => selectFefoBatch([], -1, '2026-12-23')).toThrow(/requestedQtyUnits/i);
    expect(() => selectFefoBatch([], 1e20, '2026-12-23')).toThrow(/requestedQtyUnits/i);
    expect(
      selectFefoBatch(
        [
          {
            id: 1,
            medicineId: 1,
            batchNo: 'NEG',
            expiryDate: '2027-01-01',
            mrp: 10,
            ptr: 5,
            qtyUnits: 5,
            reservedUnits: 10,
            availableUnits: -5,
            isExpired: false,
          },
        ],
        1,
        '2026-12-23',
      ),
    ).toMatchObject({ errorCode: 'NO_VALID_BATCH', totalAvailableUnits: 0 });
  });
});

describe('Tier 5 White-Box Adversarial — DB, Seeding, Auth & Settings', () => {
  it('resolves homedir fallback when env vars are unset or whitespace-only and enforces remaining CHECK/RESTRICT constraints', () => {
    const prevAppData = process.env.APPDATA;
    try {
      process.env.DB_PATH = '   ';
      process.env.ONEPILL_DATA_DIR = '  ';
      process.env.DATA_DIR = '';
      process.env.APPDATA = '   ';
      expect(resolveDbPath()).toBe(
        path.join(os.homedir(), '.1pill-voice-offline', 'data', '1pill-pharmacy.db'),
      );
    } finally {
      if (prevAppData === undefined) delete process.env.APPDATA;
      else process.env.APPDATA = prevAppData;
    }

    const { db } = openDatabase(':memory:');
    try {
      initSchema(db);
      seedDatabase(db);
      expect(() =>
        db.prepare("INSERT INTO users (username, pin_hash, role) VALUES ('u1', 'h', 'SUPERADMIN')").run(),
      ).toThrow(/CHECK/i);
      expect(() =>
        db.prepare("INSERT INTO medicines (name, pack_size) VALUES ('Bad', 0)").run(),
      ).toThrow(/CHECK/i);
      expect(() =>
        db.prepare("INSERT INTO batches (medicine_id, batch_no, expiry_date, mrp, ptr, qty_units) VALUES (1, 'B', '2027-01-01', 10, 5, -1)").run(),
      ).toThrow(/CHECK/i);
      expect(() =>
        db.prepare("INSERT INTO bills (status, discount_amount) VALUES ('DRAFT', -5)").run(),
      ).toThrow(/CHECK/i);

      // ON DELETE RESTRICT on bill_items -> medicines
      const billId = Number(db.prepare("INSERT INTO bills (status) VALUES ('DRAFT')").run().lastInsertRowid);
      db.prepare(
        "INSERT INTO bill_items (bill_id, medicine_id, batch_id, requested_qty, qty_units, unit_type, pack_size_snapshot, mrp_snapshot, unit_price, gst_percent, line_total) VALUES (?, 1, 1, 1, 1, 'TABLET', 15, 33.6, 2.24, 12, 2.24)",
      ).run(billId);
      expect(() => db.prepare('DELETE FROM medicines WHERE id = 1').run()).toThrow(/FOREIGN KEY/i);

      // BUG-07: pre-existing seed_v1_completed='false' must be updated to 'true'
      db.prepare("UPDATE settings SET value = 'false' WHERE key = 'seed_v1_completed'").run();
      seedDatabase(db);
      const flag = db.prepare("SELECT value FROM settings WHERE key = 'seed_v1_completed'").get() as { value: string };
      expect(flag.value).toBe('true');
    } finally {
      db.close();
    }
  });

  it('rejects invalid hashPin inputs, malformed scrypt strings, expired tokens, deactivated users, and supports NOCASE usernames', async () => {
    for (const bad of ['', '   ', '123', ' 12 ']) {
      expect(() => hashPin(bad)).toThrow();
    }
    for (const malformed of [
      'scrypt:16384:8:1:salt',
      'bcrypt:16384:8:1:aa:bb',
      'scrypt:1:8:1:aa:bb',
      'scrypt:3:8:1:aa:bb',
      'scrypt:16384:0:1:aa:bb',
      'scrypt:16384:8:0:aa:bb',
      'scrypt:16384:8:1:aa:abc',
      'scrypt:16384:8:1:aa:zzzz',
    ]) {
      expect(verifyPin('1234', malformed)).toBe(false);
    }

    const tokenSvc = createTokenService(20);
    const shortTok = tokenSvc.issueToken({ id: 1, username: 'admin', role: 'ADMIN', displayName: 'Admin' });
    expect(tokenSvc.verifyToken(shortTok)).not.toBeNull();
    await new Promise((r) => setTimeout(r, 40));
    expect(tokenSvc.verifyToken(shortTok)).toBeNull();

    const { app, db } = await setupAuthedApp();
    // Numeric PIN -> 400 MISSING_PIN
    const numPin = await request(app).post('/api/auth/login').send({ pin: 1234 });
    expect(numPin.status).toBe(400);

    // Case-insensitive username & omitted username
    const upper = await request(app).post('/api/auth/login').send({ username: 'ADMIN', pin: '1234' });
    expect(upper.status).toBe(200);
    const omitted = await request(app).post('/api/auth/login').send({ pin: '1234' });
    expect(omitted.status).toBe(200);
    const tok = omitted.body.token as string;

    // Non-Bearer & lowercase bearer
    expect((await request(app).get('/api/auth/me').set('Authorization', 'Basic abc')).status).toBe(401);
    expect((await request(app).get('/api/auth/me').set('Authorization', 'Bearer   ')).status).toBe(401);
    expect((await request(app).get('/api/auth/me').set('Authorization', `bearer ${tok}`)).status).toBe(200);

    // Deactivated user mid-session must immediately fail auth middleware and login
    db.prepare("UPDATE users SET is_active = 0 WHERE username = 'admin'").run();
    expect((await request(app).get('/api/auth/me').set('Authorization', `Bearer ${tok}`)).status).toBe(401);
    expect((await request(app).post('/api/auth/login').send({ username: 'admin', pin: '1234' })).status).toBe(401);
  });

  it('parses NUMBER and JSON settings with fallback and handles /api 404 and malformed body payloads', async () => {
    const { app, db, token } = await setupAuthedApp();
    db.prepare(
      "INSERT INTO settings (key, value, value_type) VALUES ('tax_rate', '18.5', 'NUMBER'), ('bad_num', 'abc', 'NUMBER'), ('cfg', '{\"a\":1}', 'JSON'), ('bad_json', '{broken', 'JSON')",
    ).run();

    const settingsRes = await request(app)
      .get('/api/settings')
      .set('Authorization', `Bearer ${token}`);
    expect(settingsRes.status).toBe(200);
    expect(settingsRes.body.settings.tax_rate).toBe(18.5);
    expect(settingsRes.body.settings.bad_num).toBe('abc');
    expect(settingsRes.body.settings.cfg).toEqual({ a: 1 });
    expect(settingsRes.body.settings.bad_json).toBe('{broken');

    const apiNotFound = await request(app).get('/api').set('Authorization', `Bearer ${token}`);
    expect(apiNotFound.status).toBe(404);
    expect(apiNotFound.body.error.code).toBe('NOT_FOUND');

    const arrBody = await request(app)
      .post('/api/auth/login')
      .set('Content-Type', 'application/json')
      .send('[]');
    expect(arrBody.status).toBe(400);
  });
});

describe('Tier 5 White-Box Adversarial — Billing, Concurrency, Validation & IPC', () => {
  it('enforces exact boundary expiry date, inactive medicine exclusion, explicit batchId, and partial-remainder split', async () => {
    let today = '2027-02-15'; // PD2612 exact expiry date
    const instance = createApp({ dbPath: ':memory:', getToday: () => today });
    instances.push(instance);
    const token = (
      await request(instance.app).post('/api/auth/login').send({ username: 'admin', pin: '1234' })
    ).body.token as string;

    const p1 = await request(instance.app).get('/api/medicines?q=Pan-D').set('Authorization', `Bearer ${token}`);
    const panD = p1.body.medicines[0] as MedicineWithStockDto;
    expect(panD.fefoBatch?.batchNo).toBe('PD2612');
    expect(panD.fefoBatch?.isExpired).toBe(false);

    today = '2027-02-16'; // 1 day past expiry -> switches to PD2704
    const p2 = await request(instance.app).get('/api/medicines?q=Pan-D').set('Authorization', `Bearer ${token}`);
    expect(p2.body.medicines[0].fefoBatch?.batchNo).toBe('PD2704');
    today = '2026-12-23';

    // Deactivated medicine hidden and rejected
    instance.db.prepare("UPDATE medicines SET is_active = 0 WHERE name = 'Telma 40'").run();
    const meds = (await request(instance.app).get('/api/medicines').set('Authorization', `Bearer ${token}`)).body.medicines as MedicineWithStockDto[];
    expect(meds.some((m) => m.name === 'Telma 40')).toBe(false);

    // Partial loose remainder + allowSplit STRIP
    const dolo = meds.find((m) => m.name === 'Dolo 650')!;
    await request(instance.app)
      .post('/api/bills/draft/items')
      .set('Authorization', `Bearer ${token}`)
      .send({ medicineId: dolo.id, qty: 5, unitType: 'TABLET' });
    await request(instance.app).post('/api/bills/draft/hold').set('Authorization', `Bearer ${token}`);

    const split = await request(instance.app)
      .post('/api/bills/draft/items')
      .set('Authorization', `Bearer ${token}`)
      .send({ medicineId: dolo.id, qty: 12, unitType: 'STRIP', allowSplit: true });
    expect(split.status).toBe(201);
    expect(split.body.addedItems.map((i: { qtyUnits: number; unitType: string }) => [i.unitType, i.qtyUnits])).toEqual([
      ['TABLET', 40],
      ['TABLET', 140],
    ]);

    // Explicit non-FEFO batchId & wrong-medicine batchId
    await request(instance.app).delete('/api/bills/draft').set('Authorization', `Bearer ${token}`);
    const dl2601 = dolo.batches.find((b) => b.batchNo === 'DL2601')!;
    const explicitOk = await request(instance.app)
      .post('/api/bills/draft/items')
      .set('Authorization', `Bearer ${token}`)
      .send({ medicineId: dolo.id, qty: 1, unitType: 'STRIP', batchId: dl2601.id });
    expect(explicitOk.status).toBe(201);
    expect(explicitOk.body.addedItems[0].batchNo).toBe('DL2601');

    const wrongBatch = await request(instance.app)
      .post('/api/bills/draft/items')
      .set('Authorization', `Bearer ${token}`)
      .send({ medicineId: panD.id, qty: 1, unitType: 'TABLET', batchId: dl2601.id });
    expect(wrongBatch.status).toBe(404);
  });

  it('rejects extreme qty/discountAmount with 400 (not 500), re-evaluates FEFO on qty decrease, and preserves discountAmount across item edits', async () => {
    const { app, db, token } = await setupAuthedApp();
    const meds = (
      await request(app).get('/api/medicines').set('Authorization', `Bearer ${token}`)
    ).body.medicines as MedicineWithStockDto[];
    const dolo = meds.find((m) => m.name === 'Dolo 650')!;
    const panD = meds.find((m) => m.name === 'Pan-D')!;

    // BUG-01: extreme qty returns 400 on POST and PATCH
    const overflowAdd = await request(app)
      .post('/api/bills/draft/items')
      .set('Authorization', `Bearer ${token}`)
      .send({ medicineId: dolo.id, qty: 1e308, unitType: 'STRIP' });
    expect(overflowAdd.status).toBe(400);
    expect(overflowAdd.body.error.code).toBe('INVALID_INPUT');

    // BUG-05: 4 strips (DL2601) -> 1 strip re-selects DL2600
    const add4 = await request(app)
      .post('/api/bills/draft/items')
      .set('Authorization', `Bearer ${token}`)
      .send({ medicineId: dolo.id, qty: 4, unitType: 'STRIP' });
    expect(add4.status).toBe(201);
    expect(add4.body.addedItems[0].batchNo).toBe('DL2601');

    const itemId = add4.body.addedItems[0].id as number;
    const overflowPatch = await request(app)
      .patch(`/api/bills/draft/items/${itemId}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ qty: 1e308, unitType: 'STRIP' });
    expect(overflowPatch.status).toBe(400);

    const patch1 = await request(app)
      .patch(`/api/bills/draft/items/${itemId}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ qty: 1, unitType: 'STRIP' });
    expect(patch1.status).toBe(200);
    expect(patch1.body.draft.items[0].batchNo).toBe('DL2600');
    expect(patch1.body.draft.items[0].unitLabel).toBe('TABLET');

    // BUG-02: extreme discountAmount returns 400 on PATCH and finalize
    const overflowDiscount = await request(app)
      .patch('/api/bills/draft')
      .set('Authorization', `Bearer ${token}`)
      .send({ discountAmount: 1e308 });
    expect(overflowDiscount.status).toBe(400);
    expect(overflowDiscount.body.error.code).toBe('INVALID_INPUT');

    const overflowFinalize = await request(app)
      .post('/api/bills/draft/finalize')
      .set('Authorization', `Bearer ${token}`)
      .send({ status: 'PAID', discountAmount: 1e308 });
    expect(overflowFinalize.status).toBe(400);

    // BUG-06: discountAmount > subtotal preserves entered discountAmount while clamping totalAmount >= 0
    const overDiscount = await request(app)
      .patch('/api/bills/draft')
      .set('Authorization', `Bearer ${token}`)
      .send({ discountAmount: 50 });
    expect(overDiscount.status).toBe(200);
    expect(overDiscount.body.draft.discountAmount).toBe(50);
    expect(overDiscount.body.draft.totalAmount).toBe(0);

    const afterDelete = await request(app)
      .delete(`/api/bills/draft/items/${itemId}`)
      .set('Authorization', `Bearer ${token}`);
    expect(afterDelete.status).toBe(200);
    expect(afterDelete.body.draft.discountAmount).toBe(50);
    expect(afterDelete.body.draft.totalAmount).toBe(0);

    const afterReAdd = await request(app)
      .post('/api/bills/draft/items')
      .set('Authorization', `Bearer ${token}`)
      .send({ medicineId: panD.id, qty: 1, unitType: 'STRIP' });
    expect(afterReAdd.status).toBe(201);
    expect(afterReAdd.body.draft.discountAmount).toBe(50);
    expect(afterReAdd.body.draft.totalAmount).toBe(170);

    // GAP-BILL-05: UDHAAR inherits customerId from draft metadata & 100% discount creates 0 ledger rows
    const custId = Number(
      db
        .prepare("INSERT INTO customers_khata (name, phone, credit_limit, current_balance) VALUES ('Sita', '9999900000', 1000, 0)")
        .run().lastInsertRowid,
    );
    await request(app)
      .patch('/api/bills/draft')
      .set('Authorization', `Bearer ${token}`)
      .send({ customerId: custId, discountAmount: 500 });

    const udhaarZero = await request(app)
      .post('/api/bills/draft/finalize')
      .set('Authorization', `Bearer ${token}`)
      .send({ status: 'UDHAAR' });
    expect(udhaarZero.status).toBe(200);
    expect(udhaarZero.body.bill.totalAmount).toBe(0);
    expect(udhaarZero.body.bill.customerId).toBe(custId);
    const ledgerCount = db
      .prepare('SELECT COUNT(*) AS cnt FROM khata_ledger WHERE customer_id = ?')
      .get(custId) as { cnt: number };
    expect(ledgerCount.cnt).toBe(0);
  });

  it('handles concurrent addItemToDraft and finalizeDraft without over-reserving or double-deducting stock', async () => {
    const { app, db, token } = await setupAuthedApp();
    const dolo = (
      await request(app).get('/api/medicines?q=Dolo').set('Authorization', `Bearer ${token}`)
    ).body.medicines[0] as MedicineWithStockDto;

    const [a1, a2] = await Promise.all([
      request(app)
        .post('/api/bills/draft/items')
        .set('Authorization', `Bearer ${token}`)
        .send({ medicineId: dolo.id, qty: 2, unitType: 'STRIP' }),
      request(app)
        .post('/api/bills/draft/items')
        .set('Authorization', `Bearer ${token}`)
        .send({ medicineId: dolo.id, qty: 2, unitType: 'STRIP' }),
    ]);
    expect([a1.status, a2.status]).toEqual([201, 201]);
    expect([a1.body.addedItems[0].batchNo, a2.body.addedItems[0].batchNo].sort()).toEqual([
      'DL2600',
      'DL2601',
    ]);

    const [f1, f2] = await Promise.all([
      request(app)
        .post('/api/bills/draft/finalize')
        .set('Authorization', `Bearer ${token}`)
        .send({ status: 'PAID' }),
      request(app)
        .post('/api/bills/draft/finalize')
        .set('Authorization', `Bearer ${token}`)
        .send({ status: 'PAID' }),
    ]);
    expect([f1.status, f2.status].sort()).toEqual([200, 404]);

    const dl2600 = db.prepare("SELECT qty_units FROM batches WHERE batch_no = 'DL2600'").get() as { qty_units: number };
    const dl2601 = db.prepare("SELECT qty_units FROM batches WHERE batch_no = 'DL2601'").get() as { qty_units: number };
    expect(dl2600.qty_units).toBe(15);
    expect(dl2601.qty_units).toBe(135);
  });

  it('ignores non-shutdown IPC messages and falls back to 127.0.0.1:3001 on empty HOST/PORT', async () => {
    // BUG-03: empty/whitespace HOST and PORT in startServer() fall back to 127.0.0.1:3001
    process.env.HOST = '   ';
    process.env.PORT = '';
    const srv = await startServer({ dbPath: ':memory:' });
    try {
      expect(srv.host).toBe('127.0.0.1');
      expect(srv.port).toBe(3001);
    } finally {
      await srv.close();
    }

    const distEntry = path.resolve(__dirname, '../../dist/index.js');
    const dataDir = makeTempDir('1pill-t5-ipc-');

    const child = spawn(process.execPath, [distEntry], {
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      env: { ...process.env, HOST: '', PORT: '0', ONEPILL_DATA_DIR: dataDir },
    });

    try {
      const info = await new Promise<{ port: number; host: string }>((resolve, reject) => {
        let buf = '';
        const timer = setTimeout(() => reject(new Error('timeout')), 10000);
        child.stdout?.on('data', (c) => {
          buf += c.toString('utf8');
          for (const line of buf.split(/\r?\n/)) {
            if (line.trim().startsWith('{')) {
              clearTimeout(timer);
              resolve(JSON.parse(line));
              return;
            }
          }
        });
      });

      expect(info.host).toBe('127.0.0.1');
      expect(info.port).toBeGreaterThan(0);

      child.send({ type: 'ping' });
      child.send('ignored');
      const health = await fetch(`http://${info.host}:${info.port}/api/health`);
      expect(health.status).toBe(200);
      expect(child.exitCode).toBeNull();

      const code = await new Promise<number | null>((resolve) => {
        child.once('exit', resolve);
        child.send({ type: 'shutdown' });
      });
      expect(code).toBe(0);
    } finally {
      if (child.exitCode === null) child.kill('SIGKILL');
    }
  });
});
