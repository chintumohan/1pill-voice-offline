import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import type { MedicineWithStockDto } from '@1pill/shared';
import { createApp, type AppInstance } from '../app';
import { initSchema } from '../db';

const instances: AppInstance[] = [];
const tempDirs: string[] = [];
const mockServers: http.Server[] = [];

function createTempDir(prefix = '1pill-voice-api-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function setupAuthedApp(opts: { dbPath?: string; asOfDate?: string } = {}) {
  const instance = createApp({
    dbPath: opts.dbPath ?? ':memory:',
    getToday: () => opts.asOfDate ?? '2026-12-23',
  });
  instances.push(instance);

  const loginRes = await request(instance.app)
    .post('/api/auth/login')
    .send({ username: 'admin', pin: '1234' });
  expect(loginRes.status).toBe(200);
  return { ...instance, token: loginRes.body.token as string };
}

afterEach(async () => {
  delete process.env.ONEPILL_VOICE_WORKER_URL;
  while (instances.length > 0) {
    instances.pop()!.close();
  }
  while (mockServers.length > 0) {
    const srv = mockServers.pop()!;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('Voice API (/api/voice) & Settings (/api/settings)', () => {
  it('enforces auth, creates medicine_vocab.txt on file DB startup, and never writes to cwd on :memory:', async () => {
    const cwdVocab = path.join(process.cwd(), 'medicine_vocab.txt');
    const existedBefore = fs.existsSync(cwdVocab);

    const mem = await setupAuthedApp({ dbPath: ':memory:' });
    expect(fs.existsSync(cwdVocab)).toBe(existedBefore);

    const unauth = await request(mem.app)
      .post('/api/voice/command')
      .send({ transcript: 'bill add 1 strip dolo 650' });
    expect(unauth.status).toBe(401);

    const dir = createTempDir();
    const dbPath = path.join(dir, 'pharmacy.db');
    await setupAuthedApp({ dbPath });

    const vocabPath = path.join(dir, 'medicine_vocab.txt');
    expect(fs.existsSync(vocabPath)).toBe(true);
    const vocabText = fs.readFileSync(vocabPath, 'utf8');
    expect(vocabText).toContain('Dolo 650');
    expect(vocabText).toContain('Pan-D');
    expect(vocabText).toContain('patta');
    expect(vocabText).toContain('goli');
  });

  it('migrates legacy bill_items table lacking voice_spoken_text column idempotently', () => {
    const db = new Database(':memory:');
    try {
      db.exec(`
        CREATE TABLE bill_items (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          bill_id INTEGER NOT NULL,
          medicine_id INTEGER NOT NULL,
          batch_id INTEGER NOT NULL,
          requested_qty INTEGER NOT NULL,
          qty_units INTEGER NOT NULL,
          unit_type TEXT NOT NULL,
          pack_size_snapshot INTEGER NOT NULL,
          mrp_snapshot REAL NOT NULL,
          unit_price REAL NOT NULL,
          gst_percent REAL NOT NULL,
          line_total REAL NOT NULL
        );
      `);
      initSchema(db);
      const cols = db
        .prepare('PRAGMA table_info(bill_items)')
        .all() as Array<{ name: string }>;
      expect(cols.some((c) => c.name === 'voice_spoken_text')).toBe(true);
    } finally {
      db.close();
    }
  });

  it('executes ADD_ITEM (strip, loose tablet, Hindi patta/goli, FEFO), UNDO_LAST, and REMOVE_ITEM', async () => {
    const { app, token } = await setupAuthedApp();

    // 2 strips Dolo 650 -> FEFO selects DL2600 (45 units available), 2*15 = 30 units, 33.60*2 = 67.20
    const addDolo = await request(app)
      .post('/api/voice/command')
      .set('Authorization', `Bearer ${token}`)
      .send({ transcript: 'bill add 2 strips dolo 650' });
    expect(addDolo.status).toBe(200);
    expect(addDolo.body.intent).toBe('ADD_ITEM');
    expect(addDolo.body.status).toBe('EXECUTED');
    expect(addDolo.body.addedItems).toHaveLength(1);
    expect(addDolo.body.addedItems[0]).toMatchObject({
      medicineName: 'Dolo 650',
      batchNo: 'DL2600',
      requestedQty: 2,
      qtyUnits: 30,
      unitType: 'STRIP',
      lineTotal: 67.2,
      spokenText: 'dolo 650',
    });

    // 5 loose tablets Pan-D via alias -> 5/15 * 220 = 73.33
    const addPanD = await request(app)
      .post('/api/voice/command')
      .set('Authorization', `Bearer ${token}`)
      .send({ transcript: 'add 5 tablets pan d' });
    expect(addPanD.status).toBe(200);
    expect(addPanD.body.status).toBe('EXECUTED');
    expect(addPanD.body.addedItems[0]).toMatchObject({
      medicineName: 'Pan-D',
      qtyUnits: 5,
      unitType: 'TABLET',
      lineTotal: 73.33,
      spokenText: 'pan d',
    });

    // 1 patta azithral -> 5 units, 131.50
    const addAzith = await request(app)
      .post('/api/voice/command')
      .set('Authorization', `Bearer ${token}`)
      .send({ transcript: '1 patta azithral' });
    expect(addAzith.status).toBe(200);
    expect(addAzith.body.status).toBe('EXECUTED');
    expect(addAzith.body.draft.items).toHaveLength(3);

    // Undo last removes Azithral 500
    const undoRes = await request(app)
      .post('/api/voice/command')
      .set('Authorization', `Bearer ${token}`)
      .send({ transcript: 'remove last' });
    expect(undoRes.status).toBe(200);
    expect(undoRes.body.intent).toBe('UNDO_LAST');
    expect(undoRes.body.status).toBe('EXECUTED');
    expect(undoRes.body.draft.items).toHaveLength(2);
    expect(
      undoRes.body.draft.items.some(
        (i: { medicineName: string }) => i.medicineName === 'Azithral 500',
      ),
    ).toBe(false);

    // Cancel specific item ("cancel dolo")
    const cancelRes = await request(app)
      .post('/api/voice/command')
      .set('Authorization', `Bearer ${token}`)
      .send({ transcript: 'cancel dolo' });
    expect(cancelRes.status).toBe(200);
    expect(cancelRes.body.intent).toBe('REMOVE_ITEM');
    expect(cancelRes.body.status).toBe('EXECUTED');
    expect(cancelRes.body.draft.items).toHaveLength(1);
    expect(cancelRes.body.draft.items[0].medicineName).toBe('Pan-D');
  });

  it('detects AMBIGUOUS_STRENGTH before generic alias when multiple strength variants exist, and resolves directly when strength is explicit', async () => {
    const { app, db, token } = await setupAuthedApp();

    // Add Telma 20 ONLY inside this test fixture (never in seed.ts)
    const info = db
      .prepare(
        `INSERT INTO medicines (name, salt_composition, manufacturer, pack_size, gst_percent, hsn_code, unit_label, is_active)
         VALUES ('Telma 20', 'Telmisartan 20mg', 'Glenmark', 15, 12, '3004', 'TABLET', 1)`,
      )
      .run();
    db.prepare(
      `INSERT INTO batches (medicine_id, batch_no, expiry_date, mrp, ptr, qty_units)
       VALUES (?, 'TM20-01', '2027-09-30', 110.0, 80.0, 45)`,
    ).run(Number(info.lastInsertRowid));

    // Strength omitted -> must return AMBIGUOUS_STRENGTH despite seeded 'telma' -> Telma 40 alias
    const ambig = await request(app)
      .post('/api/voice/command')
      .set('Authorization', `Bearer ${token}`)
      .send({ transcript: 'add 1 strip telma' });
    expect(ambig.status).toBe(200);
    expect(ambig.body.intent).toBe('ADD_ITEM');
    expect(ambig.body.status).toBe('AMBIGUOUS_STRENGTH');
    expect(ambig.body.spokenFeedback).toBe('Telma — confirm strength');
    expect(
      ambig.body.candidates.map((c: MedicineWithStockDto) => c.name).sort(),
    ).toEqual(['Telma 20', 'Telma 40']);

    // Explicit strength -> resolves directly
    const explicit40 = await request(app)
      .post('/api/voice/command')
      .set('Authorization', `Bearer ${token}`)
      .send({ transcript: 'add 1 strip telma 40' });
    expect(explicit40.status).toBe(200);
    expect(explicit40.body.status).toBe('EXECUTED');
    expect(explicit40.body.matchedMedicine.name).toBe('Telma 40');

    const explicit20 = await request(app)
      .post('/api/voice/command')
      .set('Authorization', `Bearer ${token}`)
      .send({ transcript: 'add 1 strip telma 20' });
    expect(explicit20.status).toBe(200);
    expect(explicit20.body.status).toBe('EXECUTED');
    expect(explicit20.body.matchedMedicine.name).toBe('Telma 20');
  });

  it('suggests OUT_OF_STOCK_SUBSTITUTE sharing normalized salt_composition when requested medicine has no stock', async () => {
    const { app, db, token } = await setupAuthedApp();

    // Add Calpol 650 sharing Paracetamol 650mg salt in test fixture
    const calpolInfo = db
      .prepare(
        `INSERT INTO medicines (name, salt_composition, manufacturer, pack_size, gst_percent, hsn_code, unit_label, is_active)
         VALUES ('Calpol 650', 'Paracetamol 650 mg', 'GSK', 15, 12, '3004', 'TABLET', 1)`,
      )
      .run();
    db.prepare(
      `INSERT INTO batches (medicine_id, batch_no, expiry_date, mrp, ptr, qty_units)
       VALUES (?, 'CP650-1', '2027-11-30', 32.0, 22.0, 60)`,
    ).run(Number(calpolInfo.lastInsertRowid));

    // Deplete Dolo 650 stock
    db.prepare(
      `UPDATE batches SET qty_units = 0
       WHERE medicine_id = (SELECT id FROM medicines WHERE name = 'Dolo 650')`,
    ).run();

    const res = await request(app)
      .post('/api/voice/command')
      .set('Authorization', `Bearer ${token}`)
      .send({ transcript: 'add 1 strip dolo 650' });

    expect(res.status).toBe(200);
    expect(res.body.intent).toBe('ADD_ITEM');
    expect(res.body.status).toBe('OUT_OF_STOCK_SUBSTITUTE');
    expect(res.body.spokenFeedback).toBe('Out of stock — Calpol 650 available');
    expect(res.body.matchedMedicine.name).toBe('Dolo 650');
    expect(res.body.substitute.name).toBe('Calpol 650');
  });

  it('supports HOLD_BILL, RESUME_BILL (with conflict guard), UDHAAR_BILL (customer auto-create + khata_ledger), and CLOSE_BILL (CASH/UPI)', async () => {
    const { app, db, token } = await setupAuthedApp();

    // Build Bill 1 and hold it
    await request(app)
      .post('/api/voice/command')
      .set('Authorization', `Bearer ${token}`)
      .send({ transcript: 'add 1 strip pan d' });

    const holdRes = await request(app)
      .post('/api/voice/command')
      .set('Authorization', `Bearer ${token}`)
      .send({ transcript: 'hold bill' });
    expect(holdRes.status).toBe(200);
    expect(holdRes.body.intent).toBe('HOLD_BILL');
    expect(holdRes.body.status).toBe('EXECUTED');
    expect(holdRes.body.draft).toBeNull();
    const heldBillId = holdRes.body.bill.id as number;

    // Start Bill 2 with Dolo 650
    await request(app)
      .post('/api/voice/command')
      .set('Authorization', `Bearer ${token}`)
      .send({ transcript: 'add 2 strips dolo 650' });

    // Resuming while Bill 2 is non-empty -> CONFLICT
    const resumeConflict = await request(app)
      .post('/api/voice/command')
      .set('Authorization', `Bearer ${token}`)
      .send({ transcript: `resume bill ${heldBillId}` });
    expect(resumeConflict.status).toBe(200);
    expect(resumeConflict.body.status).toBe('CONFLICT');
    expect(resumeConflict.body.errorCode).toBe('ACTIVE_DRAFT_EXISTS');

    // Close Bill 2 as UPI -> PAID + stock deducted + draft reset
    const dl2600Before = (
      db.prepare("SELECT qty_units FROM batches WHERE batch_no = 'DL2600'").get() as {
        qty_units: number;
      }
    ).qty_units;
    const upiRes = await request(app)
      .post('/api/voice/command')
      .set('Authorization', `Bearer ${token}`)
      .send({ transcript: 'upi bill' });
    expect(upiRes.status).toBe(200);
    expect(upiRes.body.intent).toBe('CLOSE_BILL');
    expect(upiRes.body.status).toBe('EXECUTED');
    expect(upiRes.body.draft).toBeNull();
    expect(upiRes.body.bill.status).toBe('PAID');
    expect(upiRes.body.bill.paymentMode).toBe('UPI');
    expect(upiRes.body.bill.totalAmount).toBe(67.2);

    const dl2600After = (
      db.prepare("SELECT qty_units FROM batches WHERE batch_no = 'DL2600'").get() as {
        qty_units: number;
      }
    ).qty_units;
    expect(dl2600After).toBe(dl2600Before - 30);

    // Resume held Bill 1
    const resumeOk = await request(app)
      .post('/api/voice/command')
      .set('Authorization', `Bearer ${token}`)
      .send({ transcript: `resume bill ${heldBillId}` });
    expect(resumeOk.status).toBe(200);
    expect(resumeOk.body.status).toBe('EXECUTED');
    expect(resumeOk.body.draft.id).toBe(heldBillId);
    expect(resumeOk.body.draft.items[0].medicineName).toBe('Pan-D');

    // Finalize resumed bill on Udhaar for Ramesh (auto-creates customer + writes khata_ledger DEBIT)
    const pd2612Before = (
      db.prepare("SELECT qty_units FROM batches WHERE batch_no = 'PD2612'").get() as {
        qty_units: number;
      }
    ).qty_units;

    const udhaarRes = await request(app)
      .post('/api/voice/command')
      .set('Authorization', `Bearer ${token}`)
      .send({ transcript: 'udhaar Ramesh' });
    expect(udhaarRes.status).toBe(200);
    expect(udhaarRes.body.intent).toBe('UDHAAR_BILL');
    expect(udhaarRes.body.status).toBe('EXECUTED');
    expect(udhaarRes.body.draft).toBeNull();
    expect(udhaarRes.body.bill.status).toBe('UDHAAR');
    expect(udhaarRes.body.customer).toMatchObject({
      name: 'Ramesh',
      currentBalance: 220,
    });

    const pd2612After = (
      db.prepare("SELECT qty_units FROM batches WHERE batch_no = 'PD2612'").get() as {
        qty_units: number;
      }
    ).qty_units;
    expect(pd2612After).toBe(pd2612Before - 15);

    const ledgerRow = db
      .prepare(
        'SELECT entry_type, amount, balance_after FROM khata_ledger WHERE customer_id = ?',
      )
      .get(udhaarRes.body.customer.id) as {
      entry_type: string;
      amount: number;
      balance_after: number;
    };
    expect(ledgerRow).toEqual({
      entry_type: 'DEBIT',
      amount: 220,
      balance_after: 220,
    });

    // Subsequent "udhaar ramesh" (case-insensitive) reuses existing customer & accumulates balance
    await request(app)
      .post('/api/voice/command')
      .set('Authorization', `Bearer ${token}`)
      .send({ transcript: 'add 1 strip azithral 500' });
    const udhaar2 = await request(app)
      .post('/api/voice/command')
      .set('Authorization', `Bearer ${token}`)
      .send({ transcript: 'udhar ramesh' });
    expect(udhaar2.status).toBe(200);
    expect(udhaar2.body.customer.id).toBe(udhaarRes.body.customer.id);
    expect(udhaar2.body.customer.currentBalance).toBe(351.5);

    // "next bill" closes as CASH
    await request(app)
      .post('/api/voice/command')
      .set('Authorization', `Bearer ${token}`)
      .send({ transcript: 'add 1 strip azithral 500' });
    const nextBill = await request(app)
      .post('/api/voice/command')
      .set('Authorization', `Bearer ${token}`)
      .send({ transcript: 'next bill' });
    expect(nextBill.status).toBe(200);
    expect(nextBill.body.bill.status).toBe('PAID');
    expect(nextBill.body.bill.paymentMode).toBe('CASH');
  });

  it('learns aliases via POST /api/voice/aliases, updates medicine_vocab.txt, and hits learned alias on next command', async () => {
    const dir = createTempDir();
    const dbPath = path.join(dir, 'pharmacy.db');
    const { app, token } = await setupAuthedApp({ dbPath });

    const medsRes = await request(app)
      .get('/api/medicines?q=Dolo')
      .set('Authorization', `Bearer ${token}`);
    const doloId = medsRes.body.medicines[0].id as number;

    const learnRes = await request(app)
      .post('/api/voice/aliases')
      .set('Authorization', `Bearer ${token}`)
      .send({
        spokenText: 'bukhar goli',
        medicineId: doloId,
        defaultUnitType: 'TABLET',
      });
    expect(learnRes.status).toBe(201);
    expect(learnRes.body.alias).toMatchObject({
      alias: 'bukhar goli',
      medicineId: doloId,
      medicineName: 'Dolo 650',
      defaultUnitType: 'TABLET',
      confidenceBoost: 1.5,
    });

    // Re-learning boosts confidence
    const boostRes = await request(app)
      .post('/api/voice/aliases')
      .set('Authorization', `Bearer ${token}`)
      .send({ spokenText: 'bukhar goli', medicineId: doloId });
    expect(boostRes.status).toBe(201);
    expect(boostRes.body.alias.confidenceBoost).toBe(2.0);

    const listRes = await request(app)
      .get('/api/voice/aliases')
      .set('Authorization', `Bearer ${token}`);
    expect(listRes.status).toBe(200);
    expect(
      listRes.body.aliases.some(
        (a: { alias: string }) => a.alias === 'bukhar goli',
      ),
    ).toBe(true);

    // Vocab file updated with learned alias
    const vocabText = fs.readFileSync(
      path.join(dir, 'medicine_vocab.txt'),
      'utf8',
    );
    expect(vocabText).toContain('bukhar goli');

    // Subsequent voice command without unit uses learned defaultUnitType ('TABLET')
    const cmdRes = await request(app)
      .post('/api/voice/command')
      .set('Authorization', `Bearer ${token}`)
      .send({ transcript: 'add 3 bukhar goli' });
    expect(cmdRes.status).toBe(200);
    expect(cmdRes.body.status).toBe('EXECUTED');
    expect(cmdRes.body.addedItems[0]).toMatchObject({
      medicineId: doloId,
      qtyUnits: 3,
      unitType: 'TABLET',
      spokenText: 'bukhar goli',
    });
  });

  it('persists voice settings via PATCH/PUT /api/settings, validates inputs, and proxies/falls back worker endpoints', async () => {
    const dir = createTempDir();
    const dbPath = path.join(dir, 'pharmacy.db');
    const first = await setupAuthedApp({ dbPath });

    // Offline worker fallback
    const offlineStatus = await request(first.app)
      .get('/api/voice/status')
      .set('Authorization', `Bearer ${first.token}`);
    expect(offlineStatus.status).toBe(200);
    expect(offlineStatus.body).toMatchObject({
      workerAvailable: false,
      state: 'idle',
      model: 'small',
      speakerMode: 'VOICE_CHIME',
      microphoneDevice: 'default',
    });

    const offlineDuck = await request(first.app)
      .post('/api/voice/test-speaker-ducking')
      .set('Authorization', `Bearer ${first.token}`)
      .send({});
    expect(offlineDuck.status).toBe(200);
    expect(offlineDuck.body.workerAvailable).toBe(false);

    // Reject invalid settings
    const badMode = await request(first.app)
      .patch('/api/settings')
      .set('Authorization', `Bearer ${first.token}`)
      .send({ voice_speaker_mode: 'INVALID_MODE' });
    expect(badMode.status).toBe(400);

    // Valid PATCH /api/settings
    const patchRes = await request(first.app)
      .patch('/api/settings')
      .set('Authorization', `Bearer ${first.token}`)
      .send({
        voice_speaker_mode: 'MUTE_TOTALS',
        voice_whisper_model: 'medium',
        voice_microphone_device: 'usb-mic-1',
      });
    expect(patchRes.status).toBe(200);
    expect(patchRes.body.settings).toMatchObject({
      voice_speaker_mode: 'MUTE_TOTALS',
      voice_whisper_model: 'medium',
      voice_microphone_device: 'usb-mic-1',
    });

    // Restart app against same SQLite DB -> settings survive
    first.close();
    const second = await setupAuthedApp({ dbPath });
    const afterRestart = await request(second.app)
      .get('/api/settings')
      .set('Authorization', `Bearer ${second.token}`);
    expect(afterRestart.status).toBe(200);
    expect(afterRestart.body.settings).toMatchObject({
      voice_speaker_mode: 'MUTE_TOTALS',
      voice_whisper_model: 'medium',
      voice_microphone_device: 'usb-mic-1',
    });

    // Mock live Python voice worker to verify proxy + /speak + /config sync
    const receivedCalls: Array<{ url: string; body: unknown }> = [];
    const mockWorker = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let parsed: unknown = null;
        try {
          parsed = raw ? JSON.parse(raw) : null;
        } catch {
          parsed = raw;
        }
        receivedCalls.push({ url: req.url ?? '', body: parsed });
        res.setHeader('Content-Type', 'application/json');
        if (req.url === '/status') {
          res.end(JSON.stringify({ ok: true, state: 'listening', micAvailable: true, vocabCount: 25 }));
        } else if (req.url === '/devices') {
          res.end(JSON.stringify({ devices: [{ id: 'usb-mic-1', name: 'USB Mic', isDefault: true }] }));
        } else if (req.url === '/test-speaker-ducking') {
          res.end(JSON.stringify({ ok: true, ducked: true, duckedSessions: 1, restored: true }));
        } else if (req.url === '/listen/start') {
          res.end(JSON.stringify({ ok: true, state: 'listening' }));
        } else {
          res.end(JSON.stringify({ ok: true }));
        }
      });
    });
    mockServers.push(mockWorker);
    await new Promise<void>((resolve) => mockWorker.listen(0, '127.0.0.1', resolve));
    const addr = mockWorker.address() as { port: number };
    process.env.ONEPILL_VOICE_WORKER_URL = `http://127.0.0.1:${addr.port}`;

    const liveStatus = await request(second.app)
      .get('/api/voice/status')
      .set('Authorization', `Bearer ${second.token}`);
    expect(liveStatus.status).toBe(200);
    expect(liveStatus.body).toMatchObject({
      workerAvailable: true,
      state: 'listening',
      micAvailable: true,
      model: 'medium',
      speakerMode: 'MUTE_TOTALS',
    });

    const liveDevices = await request(second.app)
      .get('/api/voice/devices')
      .set('Authorization', `Bearer ${second.token}`);
    expect(liveDevices.body.workerAvailable).toBe(true);
    expect(liveDevices.body.devices[0].id).toBe('usb-mic-1');

    const liveDuck = await request(second.app)
      .post('/api/voice/test-speaker-ducking')
      .set('Authorization', `Bearer ${second.token}`)
      .send({});
    expect(liveDuck.body).toMatchObject({
      ok: true,
      workerAvailable: true,
      ducked: true,
      duckedSessions: 1,
      restored: true,
    });

    const listenRes = await request(second.app)
      .post('/api/voice/listen')
      .set('Authorization', `Bearer ${second.token}`)
      .send({ active: true });
    expect(listenRes.body).toMatchObject({
      ok: true,
      workerAvailable: true,
      state: 'listening',
    });

    await request(second.app)
      .put('/api/settings')
      .set('Authorization', `Bearer ${second.token}`)
      .send({ voice_speaker_mode: 'VOICE_CHIME' });
    expect(
      receivedCalls.some((c) => c.url === '/config'),
    ).toBe(true);

    await request(second.app)
      .post('/api/voice/command')
      .set('Authorization', `Bearer ${tokenForSecond(second.token)}`)
      .send({ transcript: 'add 1 strip dolo 650' });
    expect(
      receivedCalls.some((c) => c.url === '/speak'),
    ).toBe(true);
  });

  it('forwards caller Bearer token in POST /api/voice/listen to worker /listen/start and forwards lastCommandSeq in /status', async () => {
    const { app, token } = await setupAuthedApp();

    // Offline status defaults lastCommandSeq to 0
    const offlineStatus = await request(app)
      .get('/api/voice/status')
      .set('Authorization', `Bearer ${token}`);
    expect(offlineStatus.status).toBe(200);
    expect(offlineStatus.body.lastCommandSeq).toBe(0);

    const workerCalls: Array<{ url: string; body: unknown }> = [];
    const mockWorker = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        const parsed = raw ? (JSON.parse(raw) as unknown) : null;
        workerCalls.push({ url: req.url ?? '', body: parsed });
        res.setHeader('Content-Type', 'application/json');
        if (req.url === '/listen/start') {
          res.end(JSON.stringify({ ok: true, state: 'listening' }));
        } else if (req.url === '/listen/stop') {
          res.end(JSON.stringify({ ok: true, state: 'idle' }));
        } else if (req.url === '/status') {
          res.end(
            JSON.stringify({
              ok: true,
              state: 'listening',
              micAvailable: true,
              vocabCount: 10,
              lastCommandSeq: 7,
            }),
          );
        } else {
          res.end(JSON.stringify({ ok: true }));
        }
      });
    });
    mockServers.push(mockWorker);
    await new Promise<void>((resolve) =>
      mockWorker.listen(0, '127.0.0.1', resolve),
    );
    const addr = mockWorker.address() as { port: number };
    process.env.ONEPILL_VOICE_WORKER_URL = `http://127.0.0.1:${addr.port}`;

    const startRes = await request(app)
      .post('/api/voice/listen')
      .set('Authorization', `Bearer ${token}`)
      .send({ active: true });
    expect(startRes.status).toBe(200);
    expect(startRes.body).toEqual({
      ok: true,
      workerAvailable: true,
      state: 'listening',
    });

    const startCall = workerCalls.find((c) => c.url === '/listen/start');
    expect(startCall).toBeDefined();
    expect(startCall!.body).toEqual({ authToken: token });

    const liveStatus = await request(app)
      .get('/api/voice/status')
      .set('Authorization', `Bearer ${token}`);
    expect(liveStatus.status).toBe(200);
    expect(liveStatus.body.lastCommandSeq).toBe(7);

    const stopRes = await request(app)
      .post('/api/voice/listen')
      .set('Authorization', `Bearer ${token}`)
      .send({ active: false });
    expect(stopRes.status).toBe(200);
    expect(stopRes.body).toEqual({
      ok: true,
      workerAvailable: true,
      state: 'idle',
    });
  });
});

function tokenForSecond(t: string): string {
  return t;
}
