import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { test, expect } from '@playwright/test';
import type {
  ApiErrorResponse,
  BillWithItemsDto,
} from '@1pill/shared';
import { DEFAULT_ADMIN_PIN } from '../helpers/constants';
import { startApiServer, type ApiServerHandle } from '../helpers/apiProcess';
import { queryAll, queryOne } from '../helpers/dbInspector';
import { launchElectronSession } from '../helpers/electronApp';
import { createTempDataDir, removeDirWithRetry } from '../helpers/tempDir';
import { loginViaPinUi, searchMedicineInUi } from '../helpers/uiActions';

test.describe('Tier 2 — Boundary, Corner & Negative Cases (Opaque-Box)', () => {
  // =========================================================================
  // Feature 1 Boundaries: DB & Data Folder (5 tests)
  // =========================================================================
  test.describe('Feature 1 Boundaries: DB & Data Folder', () => {
    test('B1.1 DB_PATH override creates SQLite DB at exact nested file path', async () => {
      const parentDir = createTempDataDir('1pill-dbpath-');
      const customDbPath = path.join(parentDir, 'nested', 'custom-pharmacy.db');
      const api = await startApiServer({
        dataDir: parentDir,
        keepDataDir: false,
        extraEnv: { DB_PATH: customDbPath },
      });
      try {
        expect(path.resolve(api.dbPath)).toBe(path.resolve(customDbPath));
        expect(fs.existsSync(customDbPath)).toBe(true);
      } finally {
        await api.stop({ deleteDataDir: true });
      }
    });

    test('B1.2 SQLite CHECK constraint rejects invalid bill status', async () => {
      const api = await startApiServer({ keepDataDir: true });
      const dbPath = api.dbPath;
      const dataDir = api.dataDir;
      await api.stop({ deleteDataDir: false });

      const db = new Database(dbPath);
      try {
        expect(() => {
          db.prepare("INSERT INTO bills (status) VALUES ('INVALID_STATUS')").run();
        }).toThrow(/CHECK constraint failed/i);
      } finally {
        db.close();
        await removeDirWithRetry(dataDir);
      }
    });

    test('B1.3 SQLite FOREIGN KEY constraint rejects bill_items referencing missing batch_id', async () => {
      const api = await startApiServer({ keepDataDir: true });
      const dbPath = api.dbPath;
      const dataDir = api.dataDir;
      await api.stop({ deleteDataDir: false });

      const db = new Database(dbPath);
      db.pragma('foreign_keys = ON');
      try {
        const billRes = db.prepare("INSERT INTO bills (status) VALUES ('DRAFT')").run();
        const med = db.prepare('SELECT id FROM medicines LIMIT 1').get() as { id: number };
        expect(() => {
          db.prepare(
            `INSERT INTO bill_items
             (bill_id, medicine_id, batch_id, requested_qty, qty_units, unit_type, pack_size_snapshot, mrp_snapshot, unit_price, gst_percent, line_total)
             VALUES (?, ?, 999999, 1, 1, 'TABLET', 10, 100, 10, 12, 10)`,
          ).run(billRes.lastInsertRowid, med.id);
        }).toThrow(/FOREIGN KEY constraint failed/i);
      } finally {
        db.close();
        await removeDirWithRetry(dataDir);
      }
    });

    test('B1.4 SQLite UNIQUE constraint rejects duplicate batch_no for the same medicine', async () => {
      const api = await startApiServer({ keepDataDir: true });
      const dbPath = api.dbPath;
      const dataDir = api.dataDir;
      await api.stop({ deleteDataDir: false });

      const db = new Database(dbPath);
      try {
        const dolo = db
          .prepare("SELECT id FROM medicines WHERE name = 'Dolo 650'")
          .get() as { id: number };
        expect(() => {
          db.prepare(
            "INSERT INTO batches (medicine_id, batch_no, expiry_date, mrp, ptr, qty_units) VALUES (?, 'DL2600', '2027-09-30', 33.6, 24, 15)",
          ).run(dolo.id);
        }).toThrow(/UNIQUE constraint failed/i);
      } finally {
        db.close();
        await removeDirWithRetry(dataDir);
      }
    });

    test('B1.5 API initializes cleanly when ONEPILL_DATA_DIR contains spaces', async () => {
      const baseTemp = createTempDataDir('1pill-space-root-');
      const spacedDir = path.join(baseTemp, 'my pharmacy folder', 'sub dir');
      const api = await startApiServer({
        dataDir: spacedDir,
        keepDataDir: false,
      });
      try {
        const health = await api.request<{ ok: boolean }>('/api/health');
        expect(health.status).toBe(200);
        expect(health.body.ok).toBe(true);
        expect(fs.existsSync(api.dbPath)).toBe(true);
      } finally {
        await api.stop({ deleteDataDir: false });
        await removeDirWithRetry(baseTemp);
      }
    });
  });

  // =========================================================================
  // Feature 2 Boundaries: PIN Auth & Security (6 tests)
  // =========================================================================
  test.describe('Feature 2 Boundaries: PIN Auth & Security', () => {
    let api: ApiServerHandle;

    test.beforeAll(async () => {
      api = await startApiServer();
    });

    test.afterAll(async () => {
      await api?.stop();
    });

    test('B2.1 rejects wrong PIN 9999 with 401 ApiErrorResponse', async () => {
      const res = await api.login('9999', 'admin');
      expect(res.status).toBe(401);
      expect(res.body.error).toBeDefined();
      expect(typeof res.body.error.code).toBe('string');
    });

    test('B2.2 rejects empty PIN and whitespace-only PIN', async () => {
      const emptyRes = await api.login('', 'admin');
      expect([400, 401]).toContain(emptyRes.status);
      expect(emptyRes.body.error).toBeDefined();

      const spaceRes = await api.login('    ', 'admin');
      expect([400, 401]).toContain(spaceRes.status);
      expect(spaceRes.body.error).toBeDefined();
    });

    test('B2.3 rejects login payload missing pin property with 400', async () => {
      const res = await api.request<ApiErrorResponse>('/api/auth/login', {
        method: 'POST',
        body: JSON.stringify({ username: 'admin' }),
      });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBeTruthy();
    });

    test('B2.4 rejects unknown username even with valid PIN 1234', async () => {
      const res = await api.login('1234', 'nonexistent_cashier');
      expect(res.status).toBe(401);
      expect(res.body.error).toBeDefined();
    });

    test('B2.5 rejects unauthenticated and tampered Bearer tokens across protected routes', async () => {
      const routes = [
        '/api/auth/me',
        '/api/medicines?q=',
        '/api/bills/draft',
        '/api/settings',
      ];
      for (const route of routes) {
        const noAuth = await api.request(route);
        expect(noAuth.status).toBe(401);

        const badAuth = await api.request(route, { token: 'tampered.hmac.sig' });
        expect(badAuth.status).toBe(401);
      }
    });

    test('B2.6 Web UI displays role="alert" pin-error on wrong PIN, clears input, and allows retry', async ({
      page,
    }) => {
      await page.goto(api.baseUrl);
      await page.getByTestId('login-pin-input').fill('0000');
      const badRes = page.waitForResponse(
        (r) => r.url().includes('/api/auth/login') && r.request().method() === 'POST',
      );
      await page.getByTestId('login-submit-button').click();
      expect((await badRes).status()).toBe(401);

      const alert = page.getByTestId('pin-error');
      await expect(alert).toBeVisible();
      await expect(alert).toHaveAttribute('role', 'alert');
      await expect(page.getByTestId('login-pin-input')).toHaveValue('');

      await loginViaPinUi(page, DEFAULT_ADMIN_PIN);
      await expect(page.getByTestId('pos-screen')).toBeVisible();
    });
  });

  // =========================================================================
  // Feature 3 Boundaries: Seeding & Idempotency (5 tests)
  // =========================================================================
  test.describe('Feature 3 Boundaries: Seeding & Idempotency', () => {
    test('B3.1 restarting API preserves post-sale deducted batch stock (does not reset to seed)', async () => {
      const s1 = await startApiServer({ keepDataDir: true });
      const dataDir = s1.dataDir;
      try {
        const t1 = (await s1.login()).body.token;
        const [dolo] = await s1.searchMedicines(t1, 'Dolo 650');
        await s1.request('/api/bills/draft/items', {
          method: 'POST',
          token: t1,
          body: JSON.stringify({ medicineId: dolo.id, qty: 1, unitType: 'STRIP' }),
        });
        const fin = await s1.request<{ bill: BillWithItemsDto }>(
          '/api/bills/draft/finalize',
          {
            method: 'POST',
            token: t1,
            body: JSON.stringify({ status: 'PAID', paymentMode: 'CASH' }),
          },
        );
        expect(fin.status).toBe(200);
        await s1.stop({ deleteDataDir: false });

        const s2 = await startApiServer({ dataDir, keepDataDir: false });
        try {
          const t2 = (await s2.login()).body.token;
          const [doloAfter] = await s2.searchMedicines(t2, 'Dolo 650');
          const dl2600 = doloAfter.batches.find((b) => b.batchNo === 'DL2600');
          expect(dl2600?.qtyUnits).toBe(30);
        } finally {
          await s2.stop({ deleteDataDir: true });
        }
      } catch (err) {
        await s1.stop({ deleteDataDir: true });
        throw err;
      }
    });

    test('B3.2 restarting API preserves finalized PAID bills in SQLite', async () => {
      const s1 = await startApiServer({ keepDataDir: true });
      const dataDir = s1.dataDir;
      try {
        const t1 = (await s1.login()).body.token;
        const [panD] = await s1.searchMedicines(t1, 'Pan-D');
        await s1.request('/api/bills/draft/items', {
          method: 'POST',
          token: t1,
          body: JSON.stringify({ medicineId: panD.id, qty: 1, unitType: 'STRIP' }),
        });
        const fin = await s1.request<{ bill: BillWithItemsDto }>(
          '/api/bills/draft/finalize',
          {
            method: 'POST',
            token: t1,
            body: JSON.stringify({ status: 'PAID', paymentMode: 'UPI' }),
          },
        );
        const billNo = fin.body.bill.billNumber;
        expect(billNo).toBeTruthy();
        await s1.stop({ deleteDataDir: false });

        const s2 = await startApiServer({ dataDir, keepDataDir: false });
        try {
          const t2 = (await s2.login()).body.token;
          const listRes = await s2.request<{ bills: BillWithItemsDto[] }>(
            '/api/bills?status=PAID',
            { token: t2 },
          );
          expect(listRes.status).toBe(200);
          expect(listRes.body.bills.some((b) => b.billNumber === billNo)).toBe(true);
        } finally {
          await s2.stop({ deleteDataDir: true });
        }
      } catch (err) {
        await s1.stop({ deleteDataDir: true });
        throw err;
      }
    });

    test('B3.3 expired batch DL2509 (30u) is excluded from Dolo 650 totalAvailableUnits (45+165=210)', async () => {
      const api = await startApiServer();
      try {
        const token = (await api.login()).body.token;
        const [dolo] = await api.searchMedicines(token, 'Dolo 650');
        expect(dolo.totalAvailableUnits).toBe(210);
      } finally {
        await api.stop();
      }
    });

    test('B3.4 includeExpired=true exposes DL2509 flagged as isExpired=true', async () => {
      const api = await startApiServer();
      try {
        const token = (await api.login()).body.token;
        const [dolo] = await api.searchMedicines(token, 'Dolo 650', true);
        const expired = dolo.batches.find((b) => b.batchNo === 'DL2509');
        expect(expired).toBeDefined();
        expect(expired!.isExpired).toBe(true);
      } finally {
        await api.stop();
      }
    });

    test('B3.5 GET /api/medicines/:id returns 404 for unknown medicine ID', async () => {
      const api = await startApiServer();
      try {
        const token = (await api.login()).body.token;
        const res = await api.request<ApiErrorResponse>('/api/medicines/999999', {
          token,
        });
        expect(res.status).toBe(404);
        expect(res.body.error.code).toBeTruthy();
      } finally {
        await api.stop();
      }
    });
  });

  // =========================================================================
  // Feature 4 Boundaries: Medicine Search (5 tests)
  // =========================================================================
  test.describe('Feature 4 Boundaries: Medicine Search', () => {
    let api: ApiServerHandle;
    let token: string;

    test.beforeAll(async () => {
      api = await startApiServer();
      token = (await api.login()).body.token;
    });

    test.afterAll(async () => {
      await api?.stop();
    });

    test('B4.1 unmatched search query returns empty medicines array', async () => {
      const results = await api.searchMedicines(token, 'zzznonexistent999');
      expect(results).toEqual([]);
    });

    test('B4.2 SQL wildcard and quote injection characters do not break search or leak all rows', async () => {
      for (const payload of ['%', '_', "' OR 1=1 --", '"; DROP TABLE medicines; --']) {
        const results = await api.searchMedicines(token, payload);
        expect(Array.isArray(results)).toBe(true);
        expect(results.length).toBe(0);
      }
      const after = await api.searchMedicines(token, '');
      expect(after.length).toBe(5);
    });

    test('B4.3 whitespace-only search trims and returns all seeded medicines', async () => {
      const results = await api.searchMedicines(token, '   ');
      expect(results.length).toBe(5);
    });

    test('B4.4 non-numeric medicine ID returns 400 or 404 ApiErrorResponse', async () => {
      const res = await api.request<ApiErrorResponse>('/api/medicines/not-a-num', {
        token,
      });
      expect([400, 404]).toContain(res.status);
      expect(res.body.error.code).toBeTruthy();
    });

    test('B4.5 Web UI search renders zero rows on miss and restores all rows when cleared', async ({
      page,
    }) => {
      await page.goto(api.baseUrl);
      await loginViaPinUi(page);

      await searchMedicineInUi(page, 'zzznomatch');
      await expect(page.locator('[data-testid^="medicine-row-"]')).toHaveCount(0);

      await searchMedicineInUi(page, '');
      await expect(page.locator('[data-testid^="medicine-row-"]')).toHaveCount(5);
    });
  });

  // =========================================================================
  // Feature 5 Boundaries: Cut-Strip Math & Input Validation (6 tests)
  // =========================================================================
  test.describe('Feature 5 Boundaries: Cut-Strip Math & Input Validation', () => {
    let api: ApiServerHandle;
    let token: string;

    test.beforeAll(async () => {
      api = await startApiServer();
      token = (await api.login()).body.token;
    });

    test.afterEach(async () => {
      await api.clearDraft(token);
    });

    test.afterAll(async () => {
      await api?.stop();
    });

    test('B5.1 Pan-D 15 TABLETs equals 220.00 exact (no 220.05 rounding inflation)', async () => {
      const [panD] = await api.searchMedicines(token, 'Pan-D');
      const res = await api.request<{ draft: BillWithItemsDto }>(
        '/api/bills/draft/items',
        {
          method: 'POST',
          token,
          body: JSON.stringify({
            medicineId: panD.id,
            qty: 15,
            unitType: 'TABLET',
          }),
        },
      );
      expect(res.status).toBe(201);
      expect(res.body.draft.items[0].lineTotal).toBe(220);
      expect(res.body.draft.totalAmount).toBe(220);
    });

    test('B5.2 rejects qty = 0 and negative qty = -3 with 400 Bad Request', async () => {
      const [dolo] = await api.searchMedicines(token, 'Dolo 650');
      for (const badQty of [0, -3]) {
        const res = await api.request<ApiErrorResponse>('/api/bills/draft/items', {
          method: 'POST',
          token,
          body: JSON.stringify({
            medicineId: dolo.id,
            qty: badQty,
            unitType: 'TABLET',
          }),
        });
        expect(res.status).toBe(400);
        expect(res.body.error.code).toBeTruthy();
      }
    });

    test('B5.3 rejects fractional qty = 1.5 with 400 Bad Request', async () => {
      const [dolo] = await api.searchMedicines(token, 'Dolo 650');
      const res = await api.request<ApiErrorResponse>('/api/bills/draft/items', {
        method: 'POST',
        token,
        body: JSON.stringify({
          medicineId: dolo.id,
          qty: 1.5,
          unitType: 'STRIP',
        }),
      });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBeTruthy();
    });

    test('B5.4 rejects invalid unitType ("BOX") with 400 Bad Request', async () => {
      const [dolo] = await api.searchMedicines(token, 'Dolo 650');
      const res = await api.request<ApiErrorResponse>('/api/bills/draft/items', {
        method: 'POST',
        token,
        body: JSON.stringify({
          medicineId: dolo.id,
          qty: 1,
          unitType: 'BOX',
        }),
      });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBeTruthy();
    });

    test('B5.5 rejects unknown medicineId 999999 with 404 Not Found', async () => {
      const res = await api.request<ApiErrorResponse>('/api/bills/draft/items', {
        method: 'POST',
        token,
        body: JSON.stringify({
          medicineId: 999999,
          qty: 1,
          unitType: 'STRIP',
        }),
      });
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBeTruthy();
    });

    test('B5.6 PATCH item rejects invalid qty (0, -1, 2.5) without corrupting persisted row', async () => {
      const [dolo] = await api.searchMedicines(token, 'Dolo 650');
      const added = await api.request<{ draft: BillWithItemsDto }>(
        '/api/bills/draft/items',
        {
          method: 'POST',
          token,
          body: JSON.stringify({ medicineId: dolo.id, qty: 2, unitType: 'TABLET' }),
        },
      );
      const itemId = added.body.draft.items[0].id;

      for (const badQty of [0, -1, 2.5]) {
        const res = await api.request<ApiErrorResponse>(
          `/api/bills/draft/items/${itemId}`,
          {
            method: 'PATCH',
            token,
            body: JSON.stringify({ qty: badQty }),
          },
        );
        expect(res.status).toBe(400);
      }

      const draft = await api.getDraft(token);
      expect(draft?.items[0].qtyUnits).toBe(2);
    });
  });

  // =========================================================================
  // Feature 6 Boundaries: FEFO Batch Boundaries & Errors (6 tests)
  // =========================================================================
  test.describe('Feature 6 Boundaries: FEFO Batch Boundaries & Errors', () => {
    let api: ApiServerHandle;
    let token: string;

    test.beforeAll(async () => {
      api = await startApiServer();
      token = (await api.login()).body.token;
    });

    test.afterEach(async () => {
      await api.clearDraft(token);
    });

    test.afterAll(async () => {
      await api?.stop();
    });

    test('B6.1 exact upper bound of earliest batch: 45 units Dolo 650 selects DL2600', async () => {
      const [dolo] = await api.searchMedicines(token, 'Dolo 650');
      const res = await api.request<{ draft: BillWithItemsDto }>(
        '/api/bills/draft/items',
        {
          method: 'POST',
          token,
          body: JSON.stringify({
            medicineId: dolo.id,
            qty: 45,
            unitType: 'TABLET',
          }),
        },
      );
      expect(res.status).toBe(201);
      expect(res.body.draft.items[0].batchNo).toBe('DL2600');
      expect(res.body.draft.items[0].qtyUnits).toBe(45);
    });

    test('B6.2 crossing batch bound by 1 unit: 46 units Dolo 650 skips DL2600 and selects DL2601', async () => {
      const [dolo] = await api.searchMedicines(token, 'Dolo 650');
      const res = await api.request<{ draft: BillWithItemsDto }>(
        '/api/bills/draft/items',
        {
          method: 'POST',
          token,
          body: JSON.stringify({
            medicineId: dolo.id,
            qty: 46,
            unitType: 'TABLET',
          }),
        },
      );
      expect(res.status).toBe(201);
      expect(res.body.draft.items[0].batchNo).toBe('DL2601');
      expect(res.body.draft.items[0].qtyUnits).toBe(46);
    });

    test('B6.3 requesting 166 units Dolo 650 (exceeds largest single batch 165) returns 409 INSUFFICIENT_SINGLE_BATCH_STOCK', async () => {
      const [dolo] = await api.searchMedicines(token, 'Dolo 650');
      const res = await api.request<ApiErrorResponse>('/api/bills/draft/items', {
        method: 'POST',
        token,
        body: JSON.stringify({
          medicineId: dolo.id,
          qty: 166,
          unitType: 'TABLET',
        }),
      });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('INSUFFICIENT_SINGLE_BATCH_STOCK');
    });

    test('B6.4 allowSplit=true allocates 166 units greedily across DL2600 (45) + DL2601 (121)', async () => {
      const [dolo] = await api.searchMedicines(token, 'Dolo 650');
      const res = await api.request<{ draft: BillWithItemsDto }>(
        '/api/bills/draft/items',
        {
          method: 'POST',
          token,
          body: JSON.stringify({
            medicineId: dolo.id,
            qty: 166,
            unitType: 'TABLET',
            allowSplit: true,
          }),
        },
      );
      expect(res.status).toBe(201);
      const items = res.body.draft.items;
      expect(items.length).toBe(2);
      expect(items[0].batchNo).toBe('DL2600');
      expect(items[0].qtyUnits).toBe(45);
      expect(items[1].batchNo).toBe('DL2601');
      expect(items[1].qtyUnits).toBe(121);
    });

    test('B6.5 requesting 211 units Dolo 650 (> 45+165 non-expired) returns 409 INSUFFICIENT_STOCK ignoring expired DL2509', async () => {
      const [dolo] = await api.searchMedicines(token, 'Dolo 650');
      const res = await api.request<ApiErrorResponse>('/api/bills/draft/items', {
        method: 'POST',
        token,
        body: JSON.stringify({
          medicineId: dolo.id,
          qty: 211,
          unitType: 'TABLET',
          allowSplit: true,
        }),
      });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('INSUFFICIENT_STOCK');
    });

    test('B6.6 explicitly targeting expired batch DL2509 returns 409 error', async () => {
      const [dolo] = await api.searchMedicines(token, 'Dolo 650', true);
      const expired = dolo.batches.find((b) => b.batchNo === 'DL2509')!;
      const res = await api.request<ApiErrorResponse>('/api/bills/draft/items', {
        method: 'POST',
        token,
        body: JSON.stringify({
          medicineId: dolo.id,
          qty: 1,
          unitType: 'TABLET',
          batchId: expired.id,
        }),
      });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBeTruthy();
    });
  });

  // =========================================================================
  // Feature 7 Boundaries: Persistent DRAFT Lifecycle & Errors (6 tests)
  // =========================================================================
  test.describe('Feature 7 Boundaries: Persistent DRAFT Lifecycle & Errors', () => {
    let api: ApiServerHandle;
    let token: string;

    test.beforeAll(async () => {
      api = await startApiServer();
      token = (await api.login()).body.token;
    });

    test.afterEach(async () => {
      await api.clearDraft(token);
    });

    test.afterAll(async () => {
      await api?.stop();
    });

    test('B7.1 PATCH and DELETE on non-existent itemId return 404', async () => {
      const pRes = await api.request<ApiErrorResponse>(
        '/api/bills/draft/items/999999',
        {
          method: 'PATCH',
          token,
          body: JSON.stringify({ qty: 2 }),
        },
      );
      expect(pRes.status).toBe(404);

      const dRes = await api.request<ApiErrorResponse>(
        '/api/bills/draft/items/999999',
        {
          method: 'DELETE',
          token,
        },
      );
      expect(dRes.status).toBe(404);
    });

    test('B7.2 hold and finalize reject an empty draft with 400', async () => {
      await api.request('/api/bills/draft', { method: 'POST', token });

      const holdRes = await api.request<ApiErrorResponse>('/api/bills/draft/hold', {
        method: 'POST',
        token,
      });
      expect([400, 404]).toContain(holdRes.status);

      const finRes = await api.request<ApiErrorResponse>(
        '/api/bills/draft/finalize',
        {
          method: 'POST',
          token,
          body: JSON.stringify({ status: 'PAID', paymentMode: 'CASH' }),
        },
      );
      expect([400, 404]).toContain(finRes.status);
    });

    test('B7.3 finalizing UDHAAR without customerId returns 400', async () => {
      const [dolo] = await api.searchMedicines(token, 'Dolo 650');
      await api.request('/api/bills/draft/items', {
        method: 'POST',
        token,
        body: JSON.stringify({ medicineId: dolo.id, qty: 1, unitType: 'STRIP' }),
      });

      const res = await api.request<ApiErrorResponse>('/api/bills/draft/finalize', {
        method: 'POST',
        token,
        body: JSON.stringify({ status: 'UDHAAR' }),
      });
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBeTruthy();
    });

    test('B7.4 negative discountAmount on PATCH /api/bills/draft returns 400', async () => {
      await api.request('/api/bills/draft', { method: 'POST', token });
      const res = await api.request<ApiErrorResponse>('/api/bills/draft', {
        method: 'PATCH',
        token,
        body: JSON.stringify({ discountAmount: -10 }),
      });
      expect(res.status).toBe(400);
    });

    test('B7.5 failed 409 item addition leaves existing SQLite draft items untouched', async () => {
      const [panD] = await api.searchMedicines(token, 'Pan-D');
      const [dolo] = await api.searchMedicines(token, 'Dolo 650');

      await api.request('/api/bills/draft/items', {
        method: 'POST',
        token,
        body: JSON.stringify({ medicineId: panD.id, qty: 1, unitType: 'STRIP' }),
      });

      const failRes = await api.request<ApiErrorResponse>('/api/bills/draft/items', {
        method: 'POST',
        token,
        body: JSON.stringify({ medicineId: dolo.id, qty: 99, unitType: 'STRIP' }),
      });
      expect(failRes.status).toBe(409);

      const draft = await api.getDraft(token);
      expect(draft?.items.length).toBe(1);
      expect(draft?.items[0].medicineName).toBe('Pan-D');
      expect(draft?.totalAmount).toBeCloseTo(220.0, 2);

      const dbItems = queryAll(api.dbPath, 'SELECT id FROM bill_items WHERE bill_id = ?', [
        draft!.id,
      ]);
      expect(dbItems.length).toBe(1);
    });

    test('B7.6 Web UI shows role="alert" pos-error-banner on excessive stock without clearing cart', async ({
      page,
    }) => {
      const [panD] = await api.searchMedicines(token, 'Pan-D');
      const [dolo] = await api.searchMedicines(token, 'Dolo 650');

      await page.goto(api.baseUrl);
      await loginViaPinUi(page);

      await page.getByTestId(`search-unit-strip-${panD.id}`).click();
      await page.getByTestId(`search-qty-${panD.id}`).fill('1');
      const addPan = page.waitForResponse((r) =>
        r.url().includes('/api/bills/draft/items'),
      );
      await page.getByTestId(`add-medicine-${panD.id}`).click();
      await addPan;
      await expect(page.getByTestId('bill-total')).toContainText('220.00');

      await page.getByTestId(`search-unit-strip-${dolo.id}`).click();
      await page.getByTestId(`search-qty-${dolo.id}`).fill('99');
      const addFail = page.waitForResponse((r) =>
        r.url().includes('/api/bills/draft/items'),
      );
      await page.getByTestId(`add-medicine-${dolo.id}`).click();
      expect((await addFail).status()).toBe(409);

      const errBanner = page.getByTestId('pos-error-banner');
      await expect(errBanner).toBeVisible();
      await expect(errBanner).toHaveAttribute('role', 'alert');
      await expect(page.getByTestId('bill-total')).toContainText('220.00');
      await expect(page.locator('[data-testid="bill-items-list"] [data-testid^="bill-item-"]')).toHaveCount(1);
    });
  });

  // =========================================================================
  // Feature 8 Boundaries: Desktop & Process Boundaries (5 tests)
  // =========================================================================
  test.describe('Feature 8 Boundaries: Desktop & Process Boundaries', () => {
    test('B8.1 unknown frontend client routes fall back cleanly to SPA index.html', async () => {
      const api = await startApiServer({ includeWebDist: true });
      try {
        const res = await fetch(`${api.baseUrl}/pos/draft/123`);
        const text = await res.text();
        expect(res.status).toBe(200);
        expect(text).toContain('<div id="root"');
      } finally {
        await api.stop();
      }
    });

    test('B8.2 malformed JSON payload returns 400 without crashing Express API process', async () => {
      const api = await startApiServer();
      try {
        const badRes = await fetch(`${api.baseUrl}/api/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{broken_json',
        });
        expect(badRes.status).toBe(400);

        const health = await api.request<{ ok: boolean }>('/api/health');
        expect(health.status).toBe(200);
        expect(health.body.ok).toBe(true);
      } finally {
        await api.stop();
      }
    });

    test('B8.3 two API instances run concurrently on distinct dynamic ports and isolated DBs', async () => {
      const apiA = await startApiServer();
      const apiB = await startApiServer();
      try {
        expect(apiA.port).not.toBe(apiB.port);
        expect(path.resolve(apiA.dbPath)).not.toBe(path.resolve(apiB.dbPath));

        const tokA = (await apiA.login()).body.token;
        const tokB = (await apiB.login()).body.token;
        const [doloA] = await apiA.searchMedicines(tokA, 'Dolo 650');
        await apiA.request('/api/bills/draft/items', {
          method: 'POST',
          token: tokA,
          body: JSON.stringify({ medicineId: doloA.id, qty: 1, unitType: 'STRIP' }),
        });

        const draftA = await apiA.getDraft(tokA);
        const draftB = await apiB.getDraft(tokB);
        expect(draftA?.items.length).toBe(1);
        expect(draftB === null || draftB.items.length === 0).toBe(true);

        const dbCountB = queryOne<{ c: number }>(
          apiB.dbPath,
          'SELECT COUNT(*) AS c FROM bill_items',
        );
        expect(dbCountB?.c).toBe(0);
      } finally {
        await apiA.stop();
        await apiB.stop();
      }
    });

    test('B8.4 Electron denies external window.open popups and preserves local origin', async () => {
      const session = await launchElectronSession();
      try {
        const initialUrl = session.page.url();
        const popupResult = await session.page.evaluate(() => {
          const w = window.open('https://example.com', '_blank');
          return w === null;
        });
        expect(popupResult).toBe(true);
        expect(session.page.url()).toBe(initialUrl);
        expect(session.app.windows().length).toBe(1);
      } finally {
        await session.close();
      }
    });

    test('B8.5 Electron launches cleanly in second isolated ONEPILL_DATA_DIR without single-instance lock collision', async () => {
      const s1 = await launchElectronSession();
      const s2 = await launchElectronSession();
      try {
        await expect(s1.page.getByTestId('pin-login-screen')).toBeVisible();
        await expect(s2.page.getByTestId('pin-login-screen')).toBeVisible();
        expect(s1.page.url()).not.toBe(s2.page.url());
      } finally {
        await s2.close();
        await s1.close();
      }
    });
  });
});
