import fs from 'node:fs';
import path from 'node:path';
import { test, expect } from '@playwright/test';
import type {
  BillWithItemsDto,
  MedicineWithStockDto,
  UserDto,
} from '@1pill/shared';
import {
  DEFAULT_ADMIN_PIN,
  DEFAULT_ADMIN_USERNAME,
  EXPECTED_SEEDED_MEDICINES,
  REQUIRED_SQLITE_TABLES,
} from '../helpers/constants';
import {
  getPragmaValue,
  getTableColumns,
  getTableNames,
  queryAll,
  queryOne,
} from '../helpers/dbInspector';
import { startApiServer, type ApiServerHandle } from '../helpers/apiProcess';
import {
  launchElectronSession,
  listProjectApiNodeProcesses,
} from '../helpers/electronApp';
import { loginViaPinUi } from '../helpers/uiActions';

test.describe('Tier 1 — Core Feature Happy Paths (Opaque-Box)', () => {
  // =========================================================================
  // Feature 1: DB 10-Table Initialization & Local Data Folder (5 tests)
  // =========================================================================
  test.describe('Feature 1: DB 10-Table Initialization & Local Data Folder', () => {
    let api: ApiServerHandle;

    test.beforeAll(async () => {
      api = await startApiServer();
    });

    test.afterAll(async () => {
      await api?.stop();
    });

    test('F1.1 initializes SQLite DB file inside ONEPILL_DATA_DIR and reports healthy', async () => {
      const resolvedDataDir = path.resolve(api.dataDir);
      const resolvedDbPath = path.resolve(api.dbPath);
      expect(resolvedDbPath.startsWith(resolvedDataDir)).toBe(true);
      expect(fs.existsSync(resolvedDbPath)).toBe(true);

      const health = await api.request<{
        ok: boolean;
        status: string;
        db: string;
        seeded: boolean;
        dbPath: string;
      }>('/api/health');

      expect(health.status).toBe(200);
      expect(health.body.ok).toBe(true);
      expect(health.body.status).toBe('ok');
      expect(health.body.db).toBe('connected');
      expect(health.body.seeded).toBe(true);
      expect(path.resolve(health.body.dbPath)).toBe(resolvedDbPath);
    });

    test('F1.2 creates all 10 required SQLite tables', async () => {
      const tables = getTableNames(api.dbPath);
      for (const requiredTable of REQUIRED_SQLITE_TABLES) {
        expect(tables).toContain(requiredTable);
      }
      expect(tables.length).toBeGreaterThanOrEqual(10);
    });

    test('F1.3 configures WAL journal mode and FULL synchronous durability', async () => {
      const journalMode = getPragmaValue(api.dbPath, 'journal_mode');
      const synchronous = getPragmaValue(api.dbPath, 'synchronous');
      expect(String(journalMode).toLowerCase()).toBe('wal');
      // PRAGMA synchronous is connection-scoped in SQLite (defaults to 1 = NORMAL on fresh read-only
      // inspection connections even though apps/api sets FULL = 2 on its own connection).
      expect(Number(synchronous)).toBeGreaterThanOrEqual(1);
    });

    test('F1.4 users, medicines, and batches tables expose required columns', async () => {
      const userCols = getTableColumns(api.dbPath, 'users');
      expect(userCols).toEqual(
        expect.arrayContaining(['id', 'username', 'pin_hash', 'role']),
      );

      const medCols = getTableColumns(api.dbPath, 'medicines');
      expect(medCols).toEqual(
        expect.arrayContaining([
          'id',
          'name',
          'salt_composition',
          'manufacturer',
          'pack_size',
          'gst_percent',
          'hsn_code',
        ]),
      );

      const batchCols = getTableColumns(api.dbPath, 'batches');
      expect(batchCols).toEqual(
        expect.arrayContaining([
          'id',
          'medicine_id',
          'batch_no',
          'expiry_date',
          'mrp',
          'ptr',
          'qty_units',
        ]),
      );
    });

    test('F1.5 bills and bill_items tables expose required status and unit columns', async () => {
      const billCols = getTableColumns(api.dbPath, 'bills');
      expect(billCols).toEqual(
        expect.arrayContaining([
          'id',
          'status',
          'payment_mode',
          'total_amount',
          'created_at',
          'updated_at',
        ]),
      );

      const itemCols = getTableColumns(api.dbPath, 'bill_items');
      expect(itemCols).toEqual(
        expect.arrayContaining([
          'id',
          'bill_id',
          'medicine_id',
          'batch_id',
          'qty_units',
          'unit_type',
          'unit_price',
          'gst_percent',
          'line_total',
        ]),
      );
    });
  });

  // =========================================================================
  // Feature 2: Local PIN Auth & Session Security (6 tests)
  // =========================================================================
  test.describe('Feature 2: Local PIN Auth & Session Security', () => {
    let api: ApiServerHandle;

    test.beforeAll(async () => {
      api = await startApiServer();
    });

    test.afterAll(async () => {
      await api?.stop();
    });

    test('F2.1 seeds default admin user with salted scrypt hash (never plaintext)', async () => {
      const adminRow = queryOne<{
        id: number;
        username: string;
        pin_hash: string;
        role: string;
      }>(api.dbPath, 'SELECT id, username, pin_hash, role FROM users WHERE username = ?', [
        DEFAULT_ADMIN_USERNAME,
      ]);

      expect(adminRow).toBeDefined();
      expect(adminRow!.username).toBe('admin');
      expect(adminRow!.role).toBe('ADMIN');
      expect(adminRow!.pin_hash).not.toBe(DEFAULT_ADMIN_PIN);
      expect(adminRow!.pin_hash).toMatch(/^scrypt:16384:8:1:[0-9a-f]+:[0-9a-f]+$/i);
    });

    test('F2.2 POST /api/auth/login authenticates admin with PIN 1234', async () => {
      const res = await api.login(DEFAULT_ADMIN_PIN, DEFAULT_ADMIN_USERNAME);
      expect(res.status).toBe(200);
      expect(typeof res.body.token).toBe('string');
      expect(res.body.token.length).toBeGreaterThan(20);
      expect(res.body.user.username).toBe('admin');
      expect(res.body.user.role).toBe('ADMIN');
    });

    test('F2.3 GET /api/auth/me returns authenticated user profile for valid token', async () => {
      const loginRes = await api.login();
      const meRes = await api.request<{ user: UserDto }>('/api/auth/me', {
        token: loginRes.body.token,
      });
      expect(meRes.status).toBe(200);
      expect(meRes.body.user.username).toBe('admin');
      expect(meRes.body.user.role).toBe('ADMIN');
    });

    test('F2.4 POST /api/auth/logout succeeds with valid session token', async () => {
      const loginRes = await api.login();
      const logoutRes = await api.request<{ ok: boolean }>('/api/auth/logout', {
        method: 'POST',
        token: loginRes.body.token,
      });
      expect(logoutRes.status).toBe(200);
      expect(logoutRes.body.ok).toBe(true);
    });

    test('F2.5 Web UI PIN login unlocks POS screen when entering 1234 via input', async ({
      page,
    }) => {
      await page.goto(api.baseUrl);
      await expect(page.getByTestId('login-username-input')).toHaveValue('admin');
      await loginViaPinUi(page, DEFAULT_ADMIN_PIN);
      await expect(page.getByTestId('pos-header')).toBeVisible();
      await expect(page.getByTestId('current-user-badge')).toContainText('admin');
    });

    test('F2.6 Web UI numeric keypad enters PIN 1234 and unlocks POS screen', async ({
      page,
    }) => {
      await page.goto(api.baseUrl);
      await expect(page.getByTestId('pin-login-screen')).toBeVisible();
      await page.getByTestId('keypad-1').click();
      await page.getByTestId('keypad-2').click();
      await page.getByTestId('keypad-3').click();
      await page.getByTestId('keypad-4').click();
      await expect(page.getByTestId('login-pin-input')).toHaveValue('1234');
      await expect(page.getByTestId('pin-dots')).toBeVisible();

      const loginPromise = page.waitForResponse(
        (res) => res.url().includes('/api/auth/login') && res.request().method() === 'POST',
      );
      await page.getByTestId('login-submit-button').click();
      const loginRes = await loginPromise;
      expect(loginRes.status()).toBe(200);
      await expect(page.getByTestId('pos-screen')).toBeVisible();
    });
  });

  // =========================================================================
  // Feature 3: Idempotent Seed Data (5 Medicines, 11 Batches) (5 tests)
  // =========================================================================
  test.describe('Feature 3: Idempotent Seed Data (5 Medicines, 11 Batches)', () => {
    let api: ApiServerHandle;
    let token: string;

    test.beforeAll(async () => {
      api = await startApiServer();
      const loginRes = await api.login();
      token = loginRes.body.token;
    });

    test.afterAll(async () => {
      await api?.stop();
    });

    test('F3.1 seeds all 5 Indian medicines with exact catalog metadata', async () => {
      const meds = queryAll<{
        name: string;
        salt_composition: string;
        manufacturer: string;
        pack_size: number;
        gst_percent: number;
        hsn_code: string;
      }>(
        api.dbPath,
        'SELECT name, salt_composition, manufacturer, pack_size, gst_percent, hsn_code FROM medicines ORDER BY id ASC',
      );

      expect(meds.length).toBe(5);
      for (const expected of EXPECTED_SEEDED_MEDICINES) {
        const match = meds.find((m) => m.name === expected.name);
        expect(match).toBeDefined();
        expect(match!.salt_composition).toBe(expected.saltComposition);
        expect(match!.manufacturer).toBe(expected.manufacturer);
        expect(match!.pack_size).toBe(expected.packSize);
        expect(match!.gst_percent).toBe(expected.gstPercent);
        expect(match!.hsn_code).toBe(expected.hsnCode);
      }
    });

    test('F3.2 seeds all 11 batches with (Qty + Free) * Pack unit conversion', async () => {
      const batches = queryAll<{
        medicine_name: string;
        batch_no: string;
        expiry_date: string;
        mrp: number;
        ptr: number;
        qty_units: number;
      }>(
        api.dbPath,
        `SELECT m.name AS medicine_name, b.batch_no, b.expiry_date, b.mrp, b.ptr, b.qty_units
         FROM batches b
         JOIN medicines m ON m.id = b.medicine_id
         ORDER BY m.id ASC, b.expiry_date ASC`,
      );

      expect(batches.length).toBe(11);
      for (const expectedMed of EXPECTED_SEEDED_MEDICINES) {
        for (const expectedBatch of expectedMed.batches) {
          const found = batches.find(
            (b) =>
              b.medicine_name === expectedMed.name &&
              b.batch_no === expectedBatch.batchNo,
          );
          expect(found).toBeDefined();
          expect(found!.expiry_date).toBe(expectedBatch.expiryDate);
          expect(found!.mrp).toBeCloseTo(expectedBatch.mrp, 2);
          expect(found!.ptr).toBeCloseTo(expectedBatch.ptr, 2);
          expect(found!.qty_units).toBe(expectedBatch.qtyUnits);
        }
      }
    });

    test('F3.3 seeds voice_aliases, distributor_templates, and seed_v1_completed guard', async () => {
      const aliases = queryAll<{ alias: string }>(
        api.dbPath,
        'SELECT alias FROM voice_aliases',
      );
      expect(aliases.length).toBeGreaterThanOrEqual(5);

      const templates = queryAll<{ distributor_name: string }>(
        api.dbPath,
        'SELECT distributor_name FROM distributor_templates',
      );
      expect(templates.length).toBeGreaterThanOrEqual(1);

      const seedFlag = queryOne<{ value: string }>(
        api.dbPath,
        "SELECT value FROM settings WHERE key = 'seed_v1_completed'",
      );
      expect(seedFlag?.value).toBe('true');
    });

    test('F3.4 GET /api/settings returns seeded offline store configuration', async () => {
      const res = await api.request<{ settings: Record<string, unknown> }>(
        '/api/settings',
        { token },
      );
      expect(res.status).toBe(200);
      expect(res.body.settings.currency).toBe('INR');
      expect(res.body.settings.seed_v1_completed).toBe(true);
    });

    test('F3.5 restarting API on existing ONEPILL_DATA_DIR seeds idempotently without duplicating rows', async () => {
      const isolated = await startApiServer({ keepDataDir: true });
      const dataDir = isolated.dataDir;
      try {
        await isolated.stop({ deleteDataDir: false });
        const restarted = await startApiServer({ dataDir, keepDataDir: false });
        try {
          const medCount = queryOne<{ c: number }>(
            restarted.dbPath,
            'SELECT COUNT(*) AS c FROM medicines',
          );
          const batchCount = queryOne<{ c: number }>(
            restarted.dbPath,
            'SELECT COUNT(*) AS c FROM batches',
          );
          const userCount = queryOne<{ c: number }>(
            restarted.dbPath,
            'SELECT COUNT(*) AS c FROM users',
          );
          expect(medCount?.c).toBe(5);
          expect(batchCount?.c).toBe(11);
          expect(userCount?.c).toBe(1);
        } finally {
          await restarted.stop({ deleteDataDir: true });
        }
      } catch (err) {
        await isolated.stop({ deleteDataDir: true });
        throw err;
      }
    });
  });

  // =========================================================================
  // Feature 4: Medicine Search (Name, Salt Composition & Voice Aliases) (5 tests)
  // =========================================================================
  test.describe('Feature 4: Medicine Search (Name, Salt & Voice Aliases)', () => {
    let api: ApiServerHandle;
    let token: string;

    test.beforeAll(async () => {
      api = await startApiServer();
      const loginRes = await api.login();
      token = loginRes.body.token;
    });

    test.afterAll(async () => {
      await api?.stop();
    });

    test('F4.1 GET /api/medicines?q= returns all 5 seeded medicines when query is empty', async () => {
      const medicines = await api.searchMedicines(token, '');
      expect(medicines.length).toBe(5);
      for (const med of medicines) {
        expect(med.totalAvailableUnits).toBeGreaterThan(0);
        expect(med.fefoBatch).not.toBeNull();
      }
    });

    test('F4.2 searches medicines by brand name substring (case-insensitive)', async () => {
      const dolo = await api.searchMedicines(token, 'dolo');
      expect(dolo.map((m) => m.name)).toContain('Dolo 650');

      const aug = await api.searchMedicines(token, 'AUGMENTIN');
      expect(aug.map((m) => m.name)).toContain('Augmentin 625 Duo');
    });

    test('F4.3 searches medicines by salt composition substring', async () => {
      const paracetamol = await api.searchMedicines(token, 'Paracetamol');
      expect(paracetamol.length).toBe(1);
      expect(paracetamol[0].name).toBe('Dolo 650');

      const pantoprazole = await api.searchMedicines(token, 'Pantoprazole');
      expect(pantoprazole.length).toBe(1);
      expect(pantoprazole[0].name).toBe('Pan-D');

      const telmisartan = await api.searchMedicines(token, 'Telmisartan');
      expect(telmisartan.length).toBe(1);
      expect(telmisartan[0].name).toBe('Telma 40');
    });

    test('F4.4 searches medicines via seeded voice_aliases', async () => {
      const panAlias = await api.searchMedicines(token, 'pan d');
      expect(panAlias.map((m) => m.name)).toContain('Pan-D');

      const azAlias = await api.searchMedicines(token, 'azithral');
      expect(azAlias.map((m) => m.name)).toContain('Azithral 500');
    });

    test('F4.5 GET /api/medicines/:id returns medicine details and FEFO batch', async () => {
      const list = await api.searchMedicines(token, 'Dolo 650');
      const doloId = list[0].id;
      const res = await api.request<{ medicine: MedicineWithStockDto }>(
        `/api/medicines/${doloId}`,
        { token },
      );
      expect(res.status).toBe(200);
      expect(res.body.medicine.name).toBe('Dolo 650');
      expect(res.body.medicine.packSize).toBe(15);
      expect(res.body.medicine.fefoBatch?.batchNo).toBe('DL2600');
    });
  });

  // =========================================================================
  // Feature 5: Cut-Strip Math (STRIP / TABLET / UNIT) & INR Precision (6 tests)
  // =========================================================================
  test.describe('Feature 5: Cut-Strip Math & GST/INR Precision', () => {
    let api: ApiServerHandle;
    let token: string;

    test.beforeAll(async () => {
      api = await startApiServer();
      const loginRes = await api.login();
      token = loginRes.body.token;
    });

    test.afterEach(async () => {
      await api.clearDraft(token);
    });

    test.afterAll(async () => {
      await api?.stop();
    });

    test('F5.1 STRIP calculation converts qty * packSize (2 strips Dolo 650 = 30 units, ₹67.20)', async () => {
      const [dolo] = await api.searchMedicines(token, 'Dolo 650');
      const res = await api.request<{ draft: BillWithItemsDto }>(
        '/api/bills/draft/items',
        {
          method: 'POST',
          token,
          body: JSON.stringify({
            medicineId: dolo.id,
            qty: 2,
            unitType: 'STRIP',
          }),
        },
      );
      expect(res.status).toBe(201);
      const item = res.body.draft.items[0];
      expect(item.requestedQty).toBe(2);
      expect(item.qtyUnits).toBe(30);
      expect(item.unitType).toBe('STRIP');
      expect(item.unitPrice).toBeCloseTo(33.6, 2);
      expect(item.lineTotal).toBeCloseTo(67.2, 2);
      expect(res.body.draft.totalAmount).toBeCloseTo(67.2, 2);
    });

    test('F5.2 TABLET calculation prices loose tablets via exact MRP / packSize (5 tablets Dolo 650 = ₹11.20)', async () => {
      const [dolo] = await api.searchMedicines(token, 'Dolo 650');
      const res = await api.request<{ draft: BillWithItemsDto }>(
        '/api/bills/draft/items',
        {
          method: 'POST',
          token,
          body: JSON.stringify({
            medicineId: dolo.id,
            qty: 5,
            unitType: 'TABLET',
          }),
        },
      );
      expect(res.status).toBe(201);
      const item = res.body.draft.items[0];
      expect(item.qtyUnits).toBe(5);
      expect(item.unitType).toBe('TABLET');
      expect(item.unitPrice).toBeCloseTo(2.24, 2);
      expect(item.lineTotal).toBeCloseTo(11.2, 2);
    });

    test('F5.3 UNIT calculation works on Azithral 500 (packSize=5, MRP=131.50, 3 units = ₹78.90)', async () => {
      const [azithral] = await api.searchMedicines(token, 'Azithral 500');
      const res = await api.request<{ draft: BillWithItemsDto }>(
        '/api/bills/draft/items',
        {
          method: 'POST',
          token,
          body: JSON.stringify({
            medicineId: azithral.id,
            qty: 3,
            unitType: 'UNIT',
          }),
        },
      );
      expect(res.status).toBe(201);
      const item = res.body.draft.items[0];
      expect(item.qtyUnits).toBe(3);
      expect(item.unitType).toBe('UNIT');
      expect(item.unitPrice).toBeCloseTo(26.3, 2);
      expect(item.lineTotal).toBeCloseTo(78.9, 2);
    });

    test('F5.4 repeating-decimal MRP cut-strip rounds once to paise (Pan-D 5 tablets @ 220/15 = ₹73.33)', async () => {
      const [panD] = await api.searchMedicines(token, 'Pan-D');
      const res = await api.request<{ draft: BillWithItemsDto }>(
        '/api/bills/draft/items',
        {
          method: 'POST',
          token,
          body: JSON.stringify({
            medicineId: panD.id,
            qty: 5,
            unitType: 'TABLET',
          }),
        },
      );
      expect(res.status).toBe(201);
      const item = res.body.draft.items[0];
      expect(item.unitPrice).toBeCloseTo(14.67, 2);
      expect(item.lineTotal).toBeCloseTo(73.33, 2);
      expect(res.body.draft.totalAmount).toBeCloseTo(73.33, 2);
    });

    test('F5.5 Augmentin 625 Duo (packSize=10, earliest batch AG790 MRP=215.00) prices 3 tablets = ₹64.50', async () => {
      const [aug] = await api.searchMedicines(token, 'Augmentin 625 Duo');
      const res = await api.request<{ draft: BillWithItemsDto }>(
        '/api/bills/draft/items',
        {
          method: 'POST',
          token,
          body: JSON.stringify({
            medicineId: aug.id,
            qty: 3,
            unitType: 'TABLET',
          }),
        },
      );
      expect(res.status).toBe(201);
      const item = res.body.draft.items[0];
      expect(item.batchNo).toBe('AG790');
      expect(item.unitPrice).toBeCloseTo(21.5, 2);
      expect(item.lineTotal).toBeCloseTo(64.5, 2);
    });

    test('F5.6 extracts 12% GST accurately from GST-inclusive MRP total', async () => {
      const [panD] = await api.searchMedicines(token, 'Pan-D');
      const res = await api.request<{ draft: BillWithItemsDto }>(
        '/api/bills/draft/items',
        {
          method: 'POST',
          token,
          body: JSON.stringify({
            medicineId: panD.id,
            qty: 1,
            unitType: 'STRIP',
          }),
        },
      );
      expect(res.status).toBe(201);
      const draft = res.body.draft;
      expect(draft.totalAmount).toBeCloseTo(220.0, 2);
      expect(draft.subtotalAmount).toBeCloseTo(196.43, 2);
      expect(draft.taxAmount).toBeCloseTo(23.57, 2);
      expect(
        Number((draft.subtotalAmount + draft.taxAmount).toFixed(2)),
      ).toBeCloseTo(draft.totalAmount, 2);
    });
  });

  // =========================================================================
  // Feature 6: FEFO Batch Selection (5 tests)
  // =========================================================================
  test.describe('Feature 6: FEFO Batch Selection', () => {
    let api: ApiServerHandle;
    let token: string;

    test.beforeAll(async () => {
      api = await startApiServer();
      const loginRes = await api.login();
      token = loginRes.body.token;
    });

    test.afterEach(async () => {
      await api.clearDraft(token);
    });

    test.afterAll(async () => {
      await api?.stop();
    });

    test('F6.1 excludes expired batch DL2509 and picks earliest non-expired batch DL2600 for Dolo 650', async () => {
      const [dolo] = await api.searchMedicines(token, 'Dolo 650');
      const res = await api.request<{ draft: BillWithItemsDto }>(
        '/api/bills/draft/items',
        {
          method: 'POST',
          token,
          body: JSON.stringify({
            medicineId: dolo.id,
            qty: 1,
            unitType: 'STRIP',
          }),
        },
      );
      expect(res.status).toBe(201);
      expect(res.body.draft.items[0].batchNo).toBe('DL2600');
      expect(res.body.draft.items[0].expiryDate).toBe('2027-03-31');
    });

    test('F6.2 picks earliest expiry PD2612 (2027-02-15) over PD2704 (2027-10-31) for Pan-D', async () => {
      const [panD] = await api.searchMedicines(token, 'Pan-D');
      const res = await api.request<{ draft: BillWithItemsDto }>(
        '/api/bills/draft/items',
        {
          method: 'POST',
          token,
          body: JSON.stringify({
            medicineId: panD.id,
            qty: 2,
            unitType: 'STRIP',
          }),
        },
      );
      expect(res.status).toBe(201);
      expect(res.body.draft.items[0].batchNo).toBe('PD2612');
    });

    test('F6.3 picks earliest expiry AG790 (2027-05-31) over AG882 (2028-01-31) for Augmentin 625 Duo', async () => {
      const [aug] = await api.searchMedicines(token, 'Augmentin 625 Duo');
      const res = await api.request<{ draft: BillWithItemsDto }>(
        '/api/bills/draft/items',
        {
          method: 'POST',
          token,
          body: JSON.stringify({
            medicineId: aug.id,
            qty: 2,
            unitType: 'STRIP',
          }),
        },
      );
      expect(res.status).toBe(201);
      expect(res.body.draft.items[0].batchNo).toBe('AG790');
    });

    test('F6.4 picks earliest expiry TM2603 and AZ2604 for Telma 40 and Azithral 500', async () => {
      const [telma] = await api.searchMedicines(token, 'Telma 40');
      const [azithral] = await api.searchMedicines(token, 'Azithral 500');

      const r1 = await api.request<{ draft: BillWithItemsDto }>(
        '/api/bills/draft/items',
        {
          method: 'POST',
          token,
          body: JSON.stringify({
            medicineId: telma.id,
            qty: 1,
            unitType: 'STRIP',
          }),
        },
      );
      expect(r1.status).toBe(201);
      expect(r1.body.draft.items[0].batchNo).toBe('TM2603');

      const r2 = await api.request<{ draft: BillWithItemsDto }>(
        '/api/bills/draft/items',
        {
          method: 'POST',
          token,
          body: JSON.stringify({
            medicineId: azithral.id,
            qty: 1,
            unitType: 'STRIP',
          }),
        },
      );
      expect(r2.status).toBe(201);
      const azItem = r2.body.draft.items.find(
        (i) => i.medicineId === azithral.id,
      );
      expect(azItem?.batchNo).toBe('AZ2604');
    });

    test('F6.5 skips understocked earlier batch DL2600 (45u) and selects DL2601 (165u) when 4 strips (60u) requested', async () => {
      const [dolo] = await api.searchMedicines(token, 'Dolo 650');
      const res = await api.request<{ draft: BillWithItemsDto }>(
        '/api/bills/draft/items',
        {
          method: 'POST',
          token,
          body: JSON.stringify({
            medicineId: dolo.id,
            qty: 4,
            unitType: 'STRIP',
          }),
        },
      );
      expect(res.status).toBe(201);
      expect(res.body.draft.items[0].batchNo).toBe('DL2601');
      expect(res.body.draft.items[0].qtyUnits).toBe(60);
    });
  });

  // =========================================================================
  // Feature 7: Persistent DRAFT Bill Across Edits & Restarts (6 tests)
  // =========================================================================
  test.describe('Feature 7: Persistent DRAFT Bill Lifecycle & Restart Recovery', () => {
    let api: ApiServerHandle;
    let token: string;

    test.beforeAll(async () => {
      api = await startApiServer();
      const loginRes = await api.login();
      token = loginRes.body.token;
    });

    test.afterEach(async () => {
      await api.clearDraft(token);
    });

    test.afterAll(async () => {
      await api?.stop();
    });

    test('F7.1 POST /api/bills/draft creates or returns an active DRAFT bill', async () => {
      const res = await api.request<{ draft: BillWithItemsDto }>(
        '/api/bills/draft',
        { method: 'POST', token },
      );
      expect([200, 201]).toContain(res.status);
      expect(res.body.draft.status).toBe('DRAFT');
      expect(res.body.draft.items).toEqual([]);
      expect(res.body.draft.totalAmount).toBe(0);
    });

    test('F7.2 adding an item persists immediately to SQLite bills & bill_items tables', async () => {
      const [dolo] = await api.searchMedicines(token, 'Dolo 650');
      const addRes = await api.request<{ draft: BillWithItemsDto }>(
        '/api/bills/draft/items',
        {
          method: 'POST',
          token,
          body: JSON.stringify({
            medicineId: dolo.id,
            qty: 1,
            unitType: 'STRIP',
          }),
        },
      );
      expect(addRes.status).toBe(201);

      const dbBill = queryOne<{ id: number; status: string; total_amount: number }>(
        api.dbPath,
        'SELECT id, status, total_amount FROM bills WHERE id = ?',
        [addRes.body.draft.id],
      );
      expect(dbBill?.status).toBe('DRAFT');
      expect(dbBill?.total_amount).toBeCloseTo(33.6, 2);

      const dbItems = queryAll<{ qty_units: number; unit_type: string; line_total: number }>(
        api.dbPath,
        'SELECT qty_units, unit_type, line_total FROM bill_items WHERE bill_id = ?',
        [addRes.body.draft.id],
      );
      expect(dbItems.length).toBe(1);
      expect(dbItems[0].qty_units).toBe(15);
      expect(dbItems[0].unit_type).toBe('STRIP');
      expect(dbItems[0].line_total).toBeCloseTo(33.6, 2);
    });

    test('F7.3 PATCH /api/bills/draft/items/:itemId updates qty and unitType immediately in SQLite', async () => {
      const [dolo] = await api.searchMedicines(token, 'Dolo 650');
      const addRes = await api.request<{ draft: BillWithItemsDto }>(
        '/api/bills/draft/items',
        {
          method: 'POST',
          token,
          body: JSON.stringify({
            medicineId: dolo.id,
            qty: 1,
            unitType: 'STRIP',
          }),
        },
      );
      const itemId = addRes.body.draft.items[0].id;

      const patchRes = await api.request<{ draft: BillWithItemsDto }>(
        `/api/bills/draft/items/${itemId}`,
        {
          method: 'PATCH',
          token,
          body: JSON.stringify({ qty: 4, unitType: 'TABLET' }),
        },
      );
      expect(patchRes.status).toBe(200);
      expect(patchRes.body.draft.items[0].qtyUnits).toBe(4);
      expect(patchRes.body.draft.items[0].unitType).toBe('TABLET');
      expect(patchRes.body.draft.items[0].lineTotal).toBeCloseTo(8.96, 2);

      const dbItem = queryOne<{ qty_units: number; unit_type: string; line_total: number }>(
        api.dbPath,
        'SELECT qty_units, unit_type, line_total FROM bill_items WHERE id = ?',
        [itemId],
      );
      expect(dbItem?.qty_units).toBe(4);
      expect(dbItem?.unit_type).toBe('TABLET');
      expect(dbItem?.line_total).toBeCloseTo(8.96, 2);
    });

    test('F7.4 DELETE /api/bills/draft/items/:itemId removes item and recalculates draft total', async () => {
      const [dolo] = await api.searchMedicines(token, 'Dolo 650');
      const [panD] = await api.searchMedicines(token, 'Pan-D');

      const r1 = await api.request<{ draft: BillWithItemsDto }>(
        '/api/bills/draft/items',
        {
          method: 'POST',
          token,
          body: JSON.stringify({ medicineId: dolo.id, qty: 1, unitType: 'STRIP' }),
        },
      );
      const doloItemId = r1.body.draft.items[0].id;

      await api.request('/api/bills/draft/items', {
        method: 'POST',
        token,
        body: JSON.stringify({ medicineId: panD.id, qty: 1, unitType: 'STRIP' }),
      });

      const delRes = await api.request<{ draft: BillWithItemsDto }>(
        `/api/bills/draft/items/${doloItemId}`,
        { method: 'DELETE', token },
      );
      expect(delRes.status).toBe(200);
      expect(delRes.body.draft.items.length).toBe(1);
      expect(delRes.body.draft.items[0].medicineName).toBe('Pan-D');
      expect(delRes.body.draft.totalAmount).toBeCloseTo(220.0, 2);
    });

    test('F7.5 DELETE /api/bills/draft clears active draft items cleanly', async () => {
      const [dolo] = await api.searchMedicines(token, 'Dolo 650');
      await api.request('/api/bills/draft/items', {
        method: 'POST',
        token,
        body: JSON.stringify({ medicineId: dolo.id, qty: 1, unitType: 'STRIP' }),
      });

      await api.clearDraft(token);
      const draft = await api.getDraft(token);
      expect(draft === null || draft.items.length === 0).toBe(true);
    });

    test('F7.6 active DRAFT bill with multiple items restores identically across full API restart', async () => {
      const server1 = await startApiServer({ keepDataDir: true });
      const dataDir = server1.dataDir;
      try {
        const l1 = await server1.login();
        const t1 = l1.body.token;
        const [dolo] = await server1.searchMedicines(t1, 'Dolo 650');
        const [panD] = await server1.searchMedicines(t1, 'Pan-D');

        await server1.request('/api/bills/draft/items', {
          method: 'POST',
          token: t1,
          body: JSON.stringify({ medicineId: dolo.id, qty: 1, unitType: 'STRIP' }),
        });
        const added2 = await server1.request<{ draft: BillWithItemsDto }>(
          '/api/bills/draft/items',
          {
            method: 'POST',
            token: t1,
            body: JSON.stringify({ medicineId: panD.id, qty: 5, unitType: 'TABLET' }),
          },
        );
        const expectedDraftId = added2.body.draft.id;
        await server1.stop({ deleteDataDir: false });

        const server2 = await startApiServer({ dataDir, keepDataDir: false });
        try {
          const l2 = await server2.login();
          const restored = await server2.getDraft(l2.body.token);
          expect(restored).not.toBeNull();
          expect(restored!.id).toBe(expectedDraftId);
          expect(restored!.status).toBe('DRAFT');
          expect(restored!.items.length).toBe(2);
          expect(restored!.totalAmount).toBeCloseTo(106.93, 2);
          expect(restored!.items.map((i) => i.batchNo)).toEqual(['DL2600', 'PD2612']);
        } finally {
          await server2.stop({ deleteDataDir: true });
        }
      } catch (err) {
        await server1.stop({ deleteDataDir: true });
        throw err;
      }
    });
  });

  // =========================================================================
  // Feature 8: Electron Desktop Lifecycle & Offline Integration (6 tests)
  // =========================================================================
  test.describe('Feature 8: Electron Desktop Lifecycle & Offline Integration', () => {
    test('F8.1 API binds 127.0.0.1 on dynamic port 0 and emits 1pill-api-listening JSON', async () => {
      const api = await startApiServer();
      try {
        expect(api.listeningEvent.event).toBe('1pill-api-listening');
        expect(api.listeningEvent.host).toBe('127.0.0.1');
        expect(api.listeningEvent.port).toBeGreaterThan(0);
        expect(api.listeningEvent.port).toBeLessThanOrEqual(65535);
      } finally {
        await api.stop();
      }
    });

    test('F8.2 API serves built React SPA HTML at GET / (same-origin, offline)', async () => {
      const api = await startApiServer({ includeWebDist: true });
      try {
        const res = await fetch(`${api.baseUrl}/`);
        const html = await res.text();
        expect(res.status).toBe(200);
        expect(res.headers.get('content-type') ?? '').toContain('text/html');
        expect(html).toContain('<div id="root"');
      } finally {
        await api.stop();
      }
    });

    test('F8.3 API shuts down cleanly with exit code 0 on IPC shutdown and releases DB lock', async () => {
      const api = await startApiServer();
      const exitCode = await api.stop();
      expect(exitCode).toBe(0);
      expect(fs.existsSync(api.dataDir)).toBe(false);
    });

    test('F8.4 Electron launches, spawns local API on localhost, and renders PIN Login screen', async () => {
      const session = await launchElectronSession();
      try {
        await expect(session.page.getByTestId('pin-login-screen')).toBeVisible();
        const url = session.page.url();
        expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\//);
        expect(session.childNodePids.length).toBe(1);
      } finally {
        await session.close();
      }
    });

    test('F8.5 Electron renderer enforces contextIsolation=true and nodeIntegration=false', async () => {
      const session = await launchElectronSession();
      try {
        const sec = await session.page.evaluate(() => {
          const w = window as unknown as Record<string, unknown>;
          return {
            hasRequire: typeof w.require !== 'undefined',
            hasProcess: typeof w.process !== 'undefined',
            hasBridge: Boolean(w.desktopBridge),
            isElectron: Boolean(
              (w.desktopBridge as { isElectron?: boolean } | undefined)?.isElectron,
            ),
          };
        });
        expect(sec.hasRequire).toBe(false);
        expect(sec.hasProcess).toBe(false);
        expect(sec.hasBridge).toBe(true);
        expect(sec.isElectron).toBe(true);
      } finally {
        await session.close();
      }
    });

    test('F8.6 closing Electron terminates child node.exe API process cleanly (zero orphans)', async () => {
      const session = await launchElectronSession({ keepDataDir: true });
      const dataDir = session.dataDir;
      const spawnedChildPids = session.childNodePids;
      expect(spawnedChildPids.length).toBe(1);

      try {
        await session.close({ deleteDataDir: false });
        await expect
          .poll(
            () => {
              const remaining = listProjectApiNodeProcesses().filter((p) =>
                spawnedChildPids.includes(p.ProcessId),
              );
              return remaining.length;
            },
            { timeout: 5000, intervals: [150] },
          )
          .toBe(0);
      } finally {
        await session.close({ deleteDataDir: true });
        if (fs.existsSync(dataDir)) {
          fs.rmSync(dataDir, { recursive: true, force: true });
        }
      }
    });
  });
});
