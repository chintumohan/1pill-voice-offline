import { test, expect } from '@playwright/test';
import type { BillWithItemsDto } from '@1pill/shared';
import { DEFAULT_ADMIN_PIN } from '../helpers/constants';
import { startApiServer, type ApiServerHandle } from '../helpers/apiProcess';
import { queryOne } from '../helpers/dbInspector';
import {
  addMedicineFromSearchUi,
  loginViaPinUi,
  searchMedicineInUi,
} from '../helpers/uiActions';

test.describe('Tier 3 — Cross-Feature Pairwise Combinations (Opaque-Box)', () => {
  test('C1 Salt Search + Cut-Strip TABLET + FEFO Batch Selection', async () => {
    const api = await startApiServer();
    try {
      const token = (await api.login()).body.token;
      const meds = await api.searchMedicines(token, 'Amoxycillin');
      expect(meds.length).toBe(1);
      const aug = meds[0];
      expect(aug.name).toBe('Augmentin 625 Duo');

      const res = await api.request<{ draft: BillWithItemsDto }>(
        '/api/bills/draft/items',
        {
          method: 'POST',
          token,
          body: JSON.stringify({
            medicineId: aug.id,
            qty: 4,
            unitType: 'TABLET',
          }),
        },
      );
      expect(res.status).toBe(201);
      const item = res.body.draft.items[0];
      expect(item.batchNo).toBe('AG790');
      expect(item.expiryDate).toBe('2027-05-31');
      expect(item.qtyUnits).toBe(4);
      expect(item.unitPrice).toBeCloseTo(21.5, 2);
      expect(item.lineTotal).toBeCloseTo(86.0, 2);
    } finally {
      await api.stop();
    }
  });

  test('C2 Draft reservation reduces availableUnits of earlier batch and routes subsequent add to next FEFO batch', async () => {
    const api = await startApiServer();
    try {
      const token = (await api.login()).body.token;
      const [dolo] = await api.searchMedicines(token, 'Dolo 650');

      const first = await api.request<{ draft: BillWithItemsDto }>(
        '/api/bills/draft/items',
        {
          method: 'POST',
          token,
          body: JSON.stringify({
            medicineId: dolo.id,
            qty: 35,
            unitType: 'TABLET',
          }),
        },
      );
      expect(first.status).toBe(201);
      expect(first.body.draft.items[0].batchNo).toBe('DL2600');

      const [afterFirst] = await api.searchMedicines(token, 'Dolo 650');
      const dl2600 = afterFirst.batches.find((b) => b.batchNo === 'DL2600');
      expect(dl2600?.reservedUnits).toBe(35);
      expect(dl2600?.availableUnits).toBe(10);
      expect(afterFirst.totalAvailableUnits).toBe(175);

      const second = await api.request<{ draft: BillWithItemsDto }>(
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
      expect(second.status).toBe(201);
      expect(second.body.draft.items.length).toBe(2);
      expect(second.body.draft.items[1].batchNo).toBe('DL2601');
    } finally {
      await api.stop();
    }
  });

  test('C3 Removing draft item releases reserved stock back to earlier FEFO batch', async () => {
    const api = await startApiServer();
    try {
      const token = (await api.login()).body.token;
      const [dolo] = await api.searchMedicines(token, 'Dolo 650');

      const added = await api.request<{ draft: BillWithItemsDto }>(
        '/api/bills/draft/items',
        {
          method: 'POST',
          token,
          body: JSON.stringify({
            medicineId: dolo.id,
            qty: 40,
            unitType: 'TABLET',
          }),
        },
      );
      const itemId = added.body.draft.items[0].id;

      await api.request(`/api/bills/draft/items/${itemId}`, {
        method: 'DELETE',
        token,
      });

      const [afterDel] = await api.searchMedicines(token, 'Dolo 650');
      const dl2600 = afterDel.batches.find((b) => b.batchNo === 'DL2600');
      expect(dl2600?.reservedUnits).toBe(0);
      expect(dl2600?.availableUnits).toBe(45);

      const reAdded = await api.request<{ draft: BillWithItemsDto }>(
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
      expect(reAdded.status).toBe(201);
      expect(reAdded.body.draft.items[0].batchNo).toBe('DL2600');
    } finally {
      await api.stop();
    }
  });

  test('C4 Editing draft item unitType (STRIP -> TABLET -> STRIP) recalculates qty, cut-strip pricing & GST', async () => {
    const api = await startApiServer();
    try {
      const token = (await api.login()).body.token;
      const [panD] = await api.searchMedicines(token, 'Pan-D');

      const r1 = await api.request<{ draft: BillWithItemsDto }>(
        '/api/bills/draft/items',
        {
          method: 'POST',
          token,
          body: JSON.stringify({ medicineId: panD.id, qty: 1, unitType: 'STRIP' }),
        },
      );
      const itemId = r1.body.draft.items[0].id;
      expect(r1.body.draft.totalAmount).toBeCloseTo(220.0, 2);

      const r2 = await api.request<{ draft: BillWithItemsDto }>(
        `/api/bills/draft/items/${itemId}`,
        {
          method: 'PATCH',
          token,
          body: JSON.stringify({ unitType: 'TABLET', qty: 5 }),
        },
      );
      expect(r2.status).toBe(200);
      expect(r2.body.draft.items[0].qtyUnits).toBe(5);
      expect(r2.body.draft.items[0].lineTotal).toBeCloseTo(73.33, 2);

      const r3 = await api.request<{ draft: BillWithItemsDto }>(
        `/api/bills/draft/items/${itemId}`,
        {
          method: 'PATCH',
          token,
          body: JSON.stringify({ unitType: 'STRIP', qty: 2 }),
        },
      );
      expect(r3.status).toBe(200);
      expect(r3.body.draft.items[0].qtyUnits).toBe(30);
      expect(r3.body.draft.totalAmount).toBeCloseTo(440.0, 2);
      expect(
        Number((r3.body.draft.subtotalAmount + r3.body.draft.taxAmount).toFixed(2)),
      ).toBeCloseTo(440.0, 2);
    } finally {
      await api.stop();
    }
  });

  test('C5 Hold bill preserves stock reservation while clearing active draft, then resume restores it', async () => {
    const api = await startApiServer();
    try {
      const token = (await api.login()).body.token;
      const [dolo] = await api.searchMedicines(token, 'Dolo 650');

      await api.request('/api/bills/draft/items', {
        method: 'POST',
        token,
        body: JSON.stringify({ medicineId: dolo.id, qty: 2, unitType: 'STRIP' }),
      });

      const held = await api.request<{ bill: BillWithItemsDto }>(
        '/api/bills/draft/hold',
        { method: 'POST', token },
      );
      expect(held.status).toBe(200);
      expect(held.body.bill.status).toBe('HELD');

      const activeDraft = await api.getDraft(token);
      expect(activeDraft === null || activeDraft.items.length === 0).toBe(true);

      const [medDuringHold] = await api.searchMedicines(token, 'Dolo 650');
      const dl2600 = medDuringHold.batches.find((b) => b.batchNo === 'DL2600');
      expect(dl2600?.reservedUnits).toBe(30);
      expect(dl2600?.availableUnits).toBe(15);

      const resumed = await api.request<{ draft: BillWithItemsDto }>(
        `/api/bills/${held.body.bill.id}/resume`,
        { method: 'POST', token },
      );
      expect(resumed.status).toBe(200);
      expect(resumed.body.draft.status).toBe('DRAFT');
      expect(resumed.body.draft.items.length).toBe(1);
      expect(resumed.body.draft.items[0].qtyUnits).toBe(30);
    } finally {
      await api.stop();
    }
  });

  test('C6 Finalize PAID bill permanently deducts SQLite batch stock across server restart', async () => {
    const s1 = await startApiServer({ keepDataDir: true });
    const dataDir = s1.dataDir;
    try {
      const t1 = (await s1.login()).body.token;
      const [aug] = await s1.searchMedicines(t1, 'Augmentin 625 Duo');

      await s1.request('/api/bills/draft/items', {
        method: 'POST',
        token: t1,
        body: JSON.stringify({ medicineId: aug.id, qty: 1, unitType: 'STRIP' }),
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
      expect(fin.body.bill.status).toBe('PAID');
      expect(fin.body.bill.billNumber).toBeTruthy();
      await s1.stop({ deleteDataDir: false });

      const s2 = await startApiServer({ dataDir, keepDataDir: false });
      try {
        const t2 = (await s2.login()).body.token;
        const [augAfter] = await s2.searchMedicines(t2, 'Augmentin 625 Duo');
        const ag790 = augAfter.batches.find((b) => b.batchNo === 'AG790');
        expect(ag790?.qtyUnits).toBe(10);
        expect(ag790?.availableUnits).toBe(10);
      } finally {
        await s2.stop({ deleteDataDir: true });
      }
    } catch (err) {
      await s1.stop({ deleteDataDir: true });
      throw err;
    }
  });

  test('C7 Web UI Lock/Logout preserves SQLite DRAFT and re-login restores exact cart', async ({
    page,
  }) => {
    const api: ApiServerHandle = await startApiServer();
    try {
      const token = (await api.login()).body.token;
      const [dolo] = await api.searchMedicines(token, 'Dolo 650');

      await page.goto(api.baseUrl);
      await loginViaPinUi(page);

      await searchMedicineInUi(page, 'Paracetamol');
      await addMedicineFromSearchUi(page, dolo.id, { unitType: 'STRIP', qty: 1 });
      await expect(page.getByTestId('bill-total')).toContainText('33.60');

      const logoutPromise = page.waitForResponse((r) =>
        r.url().includes('/api/auth/logout'),
      );
      await page.getByTestId('logout-button').click();
      await logoutPromise;
      await expect(page.getByTestId('pin-login-screen')).toBeVisible();

      await loginViaPinUi(page, DEFAULT_ADMIN_PIN);
      await expect(page.locator('[data-testid="bill-items-list"] [data-testid^="bill-item-"]')).toHaveCount(1);
      await expect(page.getByTestId('bill-total')).toContainText('33.60');
      await expect(page.getByTestId('bill-items-list')).toContainText('DL2600');
    } finally {
      await api.stop();
    }
  });

  test('C8 Web UI browser reload hydrates DRAFT directly from SQLite with zero localStorage draft cache', async ({
    page,
  }) => {
    const api = await startApiServer();
    try {
      const token = (await api.login()).body.token;
      const [panD] = await api.searchMedicines(token, 'Pan-D');

      await page.goto(api.baseUrl);
      await loginViaPinUi(page);

      await searchMedicineInUi(page, 'Pan-D');
      await addMedicineFromSearchUi(page, panD.id, { unitType: 'TABLET', qty: 5 });
      await expect(page.getByTestId('bill-total')).toContainText('73.33');

      const localStorageLength = await page.evaluate(() => window.localStorage.length);
      expect(localStorageLength).toBe(0);

      const draftReloadPromise = page.waitForResponse(
        (r) => r.url().includes('/api/bills/draft') && r.request().method() === 'GET',
      );
      await page.reload();
      await draftReloadPromise;

      await expect(page.getByTestId('pos-screen')).toBeVisible();
      await expect(page.getByTestId('bill-total')).toContainText('73.33');
      await expect(page.getByTestId('bill-items-list')).toContainText('PD2612');
    } finally {
      await api.stop();
    }
  });

  test('C9 Web UI Qty Stepper (+) and Unit Toggle (STRIP -> TABLET) sync immediately to SQLite', async ({
    page,
  }) => {
    const api = await startApiServer();
    try {
      const token = (await api.login()).body.token;
      const [telma] = await api.searchMedicines(token, 'Telma 40');

      await page.goto(api.baseUrl);
      await loginViaPinUi(page);

      await searchMedicineInUi(page, 'Telma 40');
      await addMedicineFromSearchUi(page, telma.id, { unitType: 'STRIP', qty: 1 });

      const draftAfterAdd = await api.getDraft(token);
      const itemId = draftAfterAdd!.items[0].id;

      const incPromise = page.waitForResponse(
        (r) =>
          r.url().includes(`/api/bills/draft/items/${itemId}`) &&
          r.request().method() === 'PATCH',
      );
      await page.getByTestId(`item-qty-inc-${itemId}`).click();
      await incPromise;
      await expect(page.getByTestId(`item-line-total-${itemId}`)).toContainText('370.00');

      const togglePromise = page.waitForResponse(
        (r) =>
          r.url().includes(`/api/bills/draft/items/${itemId}`) &&
          r.request().method() === 'PATCH',
      );
      await page.getByTestId(`item-unit-tablet-${itemId}`).click();
      await togglePromise;
      await expect(page.getByTestId(`item-line-total-${itemId}`)).toContainText('24.67');

      const dbItem = queryOne<{ qty_units: number; unit_type: string; line_total: number }>(
        api.dbPath,
        'SELECT qty_units, unit_type, line_total FROM bill_items WHERE id = ?',
        [itemId],
      );
      expect(dbItem?.qty_units).toBe(2);
      expect(dbItem?.unit_type).toBe('TABLET');
      expect(dbItem?.line_total).toBeCloseTo(24.67, 2);
    } finally {
      await api.stop();
    }
  });

  test('C10 Multi-medicine mixed cut-strip + multi-batch FEFO draft persists identically across restart', async () => {
    const s1 = await startApiServer({ keepDataDir: true });
    const dataDir = s1.dataDir;
    try {
      const t1 = (await s1.login()).body.token;
      const [dolo] = await s1.searchMedicines(t1, 'Dolo 650');
      const [panD] = await s1.searchMedicines(t1, 'Pan-D');
      const [azithral] = await s1.searchMedicines(t1, 'Azithral 500');

      // Exhaust DL2600 (45 units)
      await s1.request('/api/bills/draft/items', {
        method: 'POST',
        token: t1,
        body: JSON.stringify({ medicineId: dolo.id, qty: 45, unitType: 'TABLET' }),
      });
      // Next Dolo 650 strip must pick DL2601
      await s1.request('/api/bills/draft/items', {
        method: 'POST',
        token: t1,
        body: JSON.stringify({ medicineId: dolo.id, qty: 1, unitType: 'STRIP' }),
      });
      // Pan-D exact 15 tablets = 220.00
      await s1.request('/api/bills/draft/items', {
        method: 'POST',
        token: t1,
        body: JSON.stringify({ medicineId: panD.id, qty: 15, unitType: 'TABLET' }),
      });
      // Azithral 2 strips = 263.00
      await s1.request('/api/bills/draft/items', {
        method: 'POST',
        token: t1,
        body: JSON.stringify({ medicineId: azithral.id, qty: 2, unitType: 'STRIP' }),
      });

      const expectedTotal = Number((100.8 + 33.6 + 220.0 + 263.0).toFixed(2));
      await s1.stop({ deleteDataDir: false });

      const s2 = await startApiServer({ dataDir, keepDataDir: false });
      try {
        const t2 = (await s2.login()).body.token;
        const restored = await s2.getDraft(t2);
        expect(restored).not.toBeNull();
        expect(restored!.items.length).toBe(4);
        expect(restored!.items.map((i) => i.batchNo)).toEqual([
          'DL2600',
          'DL2601',
          'PD2612',
          'AZ2604',
        ]);
        expect(restored!.totalAmount).toBeCloseTo(expectedTotal, 2);
      } finally {
        await s2.stop({ deleteDataDir: true });
      }
    } catch (err) {
      await s1.stop({ deleteDataDir: true });
      throw err;
    }
  });
});
