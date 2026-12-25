import fs from 'node:fs';
import path from 'node:path';
import { test, expect } from '@playwright/test';
import { DEFAULT_ADMIN_PIN } from '../helpers/constants';
import { startApiServer } from '../helpers/apiProcess';
import { queryAll, queryOne } from '../helpers/dbInspector';
import {
  launchElectronSession,
  listProjectApiNodeProcesses,
} from '../helpers/electronApp';
import { createTempDataDir, removeDirWithRetry } from '../helpers/tempDir';
import {
  addMedicineFromSearchUi,
  loginViaPinUi,
  searchMedicineInUi,
} from '../helpers/uiActions';

test.describe('Tier 4 — Real-World Pharmacy Desktop Scenarios (Opaque-Box)', () => {
  test('S1 Full Electron Cold-Boot -> Wrong PIN Alert -> Login 1234 -> Salt & Name Search -> Cut-Strip & FEFO -> Close -> Relaunch -> Verify Draft Restored & Zero Orphan node.exe', async () => {
    const dataDir = createTempDataDir('1pill-s1-');
    try {
      // Session 1: Cold boot Electron
      const session1 = await launchElectronSession({
        dataDir,
        keepDataDir: true,
      });
      const spawnedPids1 = session1.childNodePids;

      try {
        expect(spawnedPids1.length).toBe(1);
        const page1 = session1.page;
        await expect(page1.getByTestId('pin-login-screen')).toBeVisible();

        // Wrong PIN rejected cleanly
        await page1.getByTestId('login-pin-input').fill('9999');
        const badLogin = page1.waitForResponse((r) =>
          r.url().includes('/api/auth/login'),
        );
        await page1.getByTestId('login-submit-button').click();
        expect((await badLogin).status()).toBe(401);
        await expect(page1.getByTestId('pin-error')).toBeVisible();
        await expect(page1.getByTestId('login-pin-input')).toHaveValue('');

        // Login with valid PIN 1234
        await loginViaPinUi(page1, DEFAULT_ADMIN_PIN);
        await expect(page1.getByTestId('db-status-badge')).toBeVisible();

        // Search by salt "Paracetamol" -> add 1 STRIP Dolo 650 (DL2600, ₹33.60)
        await searchMedicineInUi(page1, 'Paracetamol');
        const doloRow = page1.locator('[data-testid^="medicine-row-"]').first();
        const doloIdAttr = await doloRow.getAttribute('data-testid');
        const doloId = Number(doloIdAttr!.replace('medicine-row-', ''));
        await addMedicineFromSearchUi(page1, doloId, {
          unitType: 'STRIP',
          qty: 1,
        });

        // Search by name "Pan-D" -> add 5 loose TABLETs (PD2612, ₹73.33)
        await searchMedicineInUi(page1, 'Pan-D');
        const panRow = page1.locator('[data-testid^="medicine-row-"]').first();
        const panIdAttr = await panRow.getAttribute('data-testid');
        const panId = Number(panIdAttr!.replace('medicine-row-', ''));
        await addMedicineFromSearchUi(page1, panId, {
          unitType: 'TABLET',
          qty: 5,
        });

        // Verify FEFO batches, expiry dates, and total in UI
        await expect(page1.getByTestId('bill-status-badge')).toContainText('DRAFT');
        await expect(page1.getByTestId('bill-items-list')).toContainText('DL2600');
        await expect(page1.getByTestId('bill-items-list')).toContainText('2027-03-31');
        await expect(page1.getByTestId('bill-items-list')).toContainText('PD2612');
        await expect(page1.getByTestId('bill-items-list')).toContainText('2027-02-15');
        await expect(page1.getByTestId('bill-total')).toContainText('106.93');
      } finally {
        await session1.close({ deleteDataDir: false });
      }

      // Verify zero orphan node.exe processes from Session 1
      await expect
        .poll(
          () =>
            listProjectApiNodeProcesses().filter((p) =>
              spawnedPids1.includes(p.ProcessId),
            ).length,
          { timeout: 5000, intervals: [150] },
        )
        .toBe(0);

      // Session 2: Relaunch Electron against the exact same ONEPILL_DATA_DIR
      const session2 = await launchElectronSession({
        dataDir,
        keepDataDir: true,
      });
      const spawnedPids2 = session2.childNodePids;

      try {
        expect(spawnedPids2.length).toBe(1);
        const page2 = session2.page;
        // Fresh app launch always requires PIN login first
        await expect(page2.getByTestId('pin-login-screen')).toBeVisible();
        await loginViaPinUi(page2, DEFAULT_ADMIN_PIN);

        // Exact DRAFT bill restored from SQLite
        await expect(page2.locator('[data-testid="bill-items-list"] [data-testid^="bill-item-"]')).toHaveCount(2);
        await expect(page2.getByTestId('bill-items-list')).toContainText('Dolo 650');
        await expect(page2.getByTestId('bill-items-list')).toContainText('DL2600');
        await expect(page2.getByTestId('bill-items-list')).toContainText('Pan-D');
        await expect(page2.getByTestId('bill-items-list')).toContainText('PD2612');
        await expect(page2.getByTestId('bill-total')).toContainText('106.93');
      } finally {
        await session2.close({ deleteDataDir: false });
      }

      await expect
        .poll(
          () =>
            listProjectApiNodeProcesses().filter((p) =>
              spawnedPids2.includes(p.ProcessId),
            ).length,
          { timeout: 5000, intervals: [150] },
        )
        .toBe(0);
    } finally {
      await removeDirWithRetry(dataDir);
    }
  });

  test('S2 Electron Counter Shift: Add -> Qty Stepper -> Remove -> Reload -> Clear Draft -> Relaunch Empty', async () => {
    const dataDir = createTempDataDir('1pill-s2-');
    try {
      const s1 = await launchElectronSession({ dataDir, keepDataDir: true });
      try {
        const page = s1.page;
        await loginViaPinUi(page);

        await searchMedicineInUi(page, 'Augmentin');
        const augRow = page.locator('[data-testid^="medicine-row-"]').first();
        const augId = Number(
          (await augRow.getAttribute('data-testid'))!.replace('medicine-row-', ''),
        );
        await addMedicineFromSearchUi(page, augId, { unitType: 'STRIP', qty: 1 });

        await searchMedicineInUi(page, 'Telma');
        const telRow = page.locator('[data-testid^="medicine-row-"]').first();
        const telId = Number(
          (await telRow.getAttribute('data-testid'))!.replace('medicine-row-', ''),
        );
        await addMedicineFromSearchUi(page, telId, { unitType: 'TABLET', qty: 3 });
        await expect(page.locator('[data-testid="bill-items-list"] [data-testid^="bill-item-"]')).toHaveCount(2);

        const itemIds = await page
          .locator('[data-testid="bill-items-list"] [data-testid^="bill-item-"]')
          .evaluateAll((els) =>
            els.map((el) => Number(el.getAttribute('data-testid')!.replace('bill-item-', ''))),
          );
        const [augItemId, telItemId] = itemIds;

        // Increment Augmentin from 1 strip (215) to 2 strips (430)
        const incWait = page.waitForResponse(
          (r) =>
            r.url().includes(`/api/bills/draft/items/${augItemId}`) &&
            r.request().method() === 'PATCH',
        );
        await page.getByTestId(`item-qty-inc-${augItemId}`).click();
        await incWait;

        // Remove Telma 40
        const delWait = page.waitForResponse(
          (r) =>
            r.url().includes(`/api/bills/draft/items/${telItemId}`) &&
            r.request().method() === 'DELETE',
        );
        await page.getByTestId(`item-remove-${telItemId}`).click();
        await delWait;

        await expect(page.locator('[data-testid="bill-items-list"] [data-testid^="bill-item-"]')).toHaveCount(1);
        await expect(page.getByTestId('bill-total')).toContainText('430.00');

        // Reload renderer window -> verify Augmentin 2 strips persisted
        const reloadDraft = page.waitForResponse(
          (r) => r.url().includes('/api/bills/draft') && r.request().method() === 'GET',
        );
        await page.reload();
        await reloadDraft;
        await expect(page.getByTestId('bill-total')).toContainText('430.00');

        // Clear draft
        const clearWait = page.waitForResponse(
          (r) => r.url().includes('/api/bills/draft') && r.request().method() === 'DELETE',
        );
        await page.getByTestId('clear-draft-button').click();
        await clearWait;
        await expect(page.getByTestId('empty-bill-state')).toBeVisible();
      } finally {
        await s1.close({ deleteDataDir: false });
      }

      // Relaunch Electron -> empty state persists
      const s2 = await launchElectronSession({ dataDir, keepDataDir: true });
      try {
        await loginViaPinUi(s2.page);
        await expect(s2.page.getByTestId('empty-bill-state')).toBeVisible();
      } finally {
        await s2.close({ deleteDataDir: false });
      }
    } finally {
      await removeDirWithRetry(dataDir);
    }
  });

  test('S3 Electron Stock Overflow & FEFO Skip Recovery Without Losing Cart State', async () => {
    const session = await launchElectronSession();
    try {
      const page = session.page;
      await loginViaPinUi(page);

      await searchMedicineInUi(page, 'Dolo 650');
      const doloRow = page.locator('[data-testid^="medicine-row-"]').first();
      const doloId = Number(
        (await doloRow.getAttribute('data-testid'))!.replace('medicine-row-', ''),
      );

      // 4 strips = 60 units > DL2600 (45u) -> auto-picks DL2601 (165u)
      await addMedicineFromSearchUi(page, doloId, { unitType: 'STRIP', qty: 4 });
      await expect(page.getByTestId('bill-items-list')).toContainText('DL2601');
      await expect(page.getByTestId('bill-total')).toContainText('134.40');

      // Attempt 15 strips (225 units) -> triggers 409 pos-error-banner without losing cart
      await page.getByTestId(`search-unit-strip-${doloId}`).click();
      await page.getByTestId(`search-qty-${doloId}`).fill('15');
      const failRes = page.waitForResponse((r) =>
        r.url().includes('/api/bills/draft/items'),
      );
      await page.getByTestId(`add-medicine-${doloId}`).click();
      expect((await failRes).status()).toBe(409);

      await expect(page.getByTestId('pos-error-banner')).toBeVisible();
      await expect(page.getByTestId('bill-total')).toContainText('134.40');

      // Recover cleanly by adding Azithral 500 (2 strips = 263.00)
      await searchMedicineInUi(page, 'Azithromycin');
      const azRow = page.locator('[data-testid^="medicine-row-"]').first();
      const azId = Number(
        (await azRow.getAttribute('data-testid'))!.replace('medicine-row-', ''),
      );
      await addMedicineFromSearchUi(page, azId, { unitType: 'STRIP', qty: 2 });
      await expect(page.getByTestId('bill-total')).toContainText('397.40');
    } finally {
      await session.close();
    }
  });

  test('S4 Electron Mid-Shift Lock/Logout & Re-Authentication Preserves Active Draft', async () => {
    const session = await launchElectronSession();
    try {
      const page = session.page;
      await loginViaPinUi(page);

      await searchMedicineInUi(page, 'Telma');
      const telRow = page.locator('[data-testid^="medicine-row-"]').first();
      const telId = Number(
        (await telRow.getAttribute('data-testid'))!.replace('medicine-row-', ''),
      );
      await addMedicineFromSearchUi(page, telId, { unitType: 'STRIP', qty: 1 });
      await expect(page.getByTestId('bill-total')).toContainText('185.00');

      const logoutWait = page.waitForResponse((r) =>
        r.url().includes('/api/auth/logout'),
      );
      await page.getByTestId('logout-button').click();
      await logoutWait;
      await expect(page.getByTestId('pin-login-screen')).toBeVisible();

      // Wrong PIN attempt on unlock
      await page.getByTestId('login-pin-input').fill('1111');
      const badWait = page.waitForResponse((r) =>
        r.url().includes('/api/auth/login'),
      );
      await page.getByTestId('login-submit-button').click();
      expect((await badWait).status()).toBe(401);
      await expect(page.getByTestId('pin-error')).toBeVisible();

      // Valid PIN restores exact shift draft
      await loginViaPinUi(page, DEFAULT_ADMIN_PIN);
      await expect(page.getByTestId('bill-items-list')).toContainText('TM2603');
      await expect(page.getByTestId('bill-total')).toContainText('185.00');
    } finally {
      await session.close();
    }
  });

  test('S5 System Chrome Browser POS End-to-End Flow Against Local API + SQLite Verification', async ({
    page,
  }) => {
    const api = await startApiServer({ includeWebDist: true });
    try {
      await page.goto(api.baseUrl);

      // Unlock via numeric keypad
      for (const digit of DEFAULT_ADMIN_PIN) {
        await page.getByTestId(`keypad-${digit}`).click();
      }
      const loginWait = page.waitForResponse((r) =>
        r.url().includes('/api/auth/login'),
      );
      await page.getByTestId('login-submit-button').click();
      await loginWait;
      await expect(page.getByTestId('pos-screen')).toBeVisible();

      // Salt search: Azithromycin -> 3 tablets (₹78.90)
      await searchMedicineInUi(page, 'Azithromycin');
      const azRow = page.locator('[data-testid^="medicine-row-"]').first();
      const azId = Number(
        (await azRow.getAttribute('data-testid'))!.replace('medicine-row-', ''),
      );
      await addMedicineFromSearchUi(page, azId, { unitType: 'TABLET', qty: 3 });

      // Salt search: Pantoprazole -> 15 tablets (₹220.00 exact)
      await searchMedicineInUi(page, 'Pantoprazole');
      const panRow = page.locator('[data-testid^="medicine-row-"]').first();
      const panId = Number(
        (await panRow.getAttribute('data-testid'))!.replace('medicine-row-', ''),
      );
      await addMedicineFromSearchUi(page, panId, { unitType: 'TABLET', qty: 15 });

      await expect(page.getByTestId('bill-total')).toContainText('298.90');

      const dbBill = queryOne<{ id: number; status: string; total_amount: number }>(
        api.dbPath,
        "SELECT id, status, total_amount FROM bills WHERE status = 'DRAFT' ORDER BY id DESC LIMIT 1",
      );
      expect(dbBill).toBeDefined();
      expect(dbBill!.total_amount).toBeCloseTo(298.9, 2);

      const dbItems = queryAll<{ qty_units: number; line_total: number }>(
        api.dbPath,
        'SELECT qty_units, line_total FROM bill_items WHERE bill_id = ? ORDER BY id ASC',
        [dbBill!.id],
      );
      expect(dbItems.length).toBe(2);
      expect(dbItems[0].qty_units).toBe(3);
      expect(dbItems[0].line_total).toBeCloseTo(78.9, 2);
      expect(dbItems[1].qty_units).toBe(15);
      expect(dbItems[1].line_total).toBeCloseTo(220.0, 2);
    } finally {
      await api.stop();
    }
  });

  test('S6 Cross-Restart Sale Finalization + Held Bill Resume Rendered in Fresh Electron Launch', async () => {
    const dataDir = createTempDataDir('1pill-s6-');
    try {
      // Phase 1: API creates Bill #1 (held), Bill #2 (finalized PAID deducting AG790), then resumes Bill #1
      const api = await startApiServer({ dataDir, keepDataDir: true });
      let dbPath = api.dbPath;
      try {
        const token = (await api.login()).body.token;
        const [dolo] = await api.searchMedicines(token, 'Dolo 650');
        const [aug] = await api.searchMedicines(token, 'Augmentin 625 Duo');

        await api.request('/api/bills/draft/items', {
          method: 'POST',
          token,
          body: JSON.stringify({ medicineId: dolo.id, qty: 2, unitType: 'STRIP' }),
        });
        const heldRes = await api.request<{ bill: { id: number } }>(
          '/api/bills/draft/hold',
          { method: 'POST', token },
        );
        const heldBillId = heldRes.body.bill.id;

        await api.request('/api/bills/draft/items', {
          method: 'POST',
          token,
          body: JSON.stringify({ medicineId: aug.id, qty: 1, unitType: 'STRIP' }),
        });
        const paidRes = await api.request('/api/bills/draft/finalize', {
          method: 'POST',
          token,
          body: JSON.stringify({ status: 'PAID', paymentMode: 'UPI' }),
        });
        expect(paidRes.status).toBe(200);

        const resumeRes = await api.request(`/api/bills/${heldBillId}/resume`, {
          method: 'POST',
          token,
        });
        expect(resumeRes.status).toBe(200);
      } finally {
        await api.stop({ deleteDataDir: false });
      }

      // Phase 2: Electron launches on same ONEPILL_DATA_DIR -> shows resumed DRAFT + reflects deducted AG790
      const electronSession = await launchElectronSession({
        dataDir,
        keepDataDir: true,
      });
      try {
        const page = electronSession.page;
        await loginViaPinUi(page);

        await expect(page.getByTestId('bill-items-list')).toContainText('Dolo 650');
        await expect(page.getByTestId('bill-items-list')).toContainText('DL2600');
        await expect(page.getByTestId('bill-total')).toContainText('67.20');

        const ag790Row = queryOne<{ qty_units: number }>(
          dbPath,
          "SELECT qty_units FROM batches WHERE batch_no = 'AG790'",
        );
        expect(ag790Row?.qty_units).toBe(10);
        expect(fs.existsSync(path.join(dataDir, '1pill-pharmacy.db'))).toBe(true);
      } finally {
        await electronSession.close({ deleteDataDir: false });
      }
    } finally {
      await removeDirWithRetry(dataDir);
    }
  });
});
