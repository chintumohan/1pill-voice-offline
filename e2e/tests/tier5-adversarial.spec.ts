import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { test, expect, _electron as electron } from '@playwright/test';
import type { ApiErrorResponse, BillWithItemsDto } from '@1pill/shared';
import {
  DEFAULT_ADMIN_PIN,
  DESKTOP_DIR,
  REPO_ROOT,
  resolveElectronExe,
} from '../helpers/constants';
import { startApiServer } from '../helpers/apiProcess';
import {
  launchElectronSession,
  listProjectApiNodeProcesses,
} from '../helpers/electronApp';
import { createTempDataDir, removeDirWithRetry } from '../helpers/tempDir';
import {
  addMedicineFromSearchUi,
  loginViaPinUi,
} from '../helpers/uiActions';

test.describe('Tier 5 — White-Box Adversarial API & Lifecycle Hardening', () => {
  test('T5.1 revoked bearer token after POST /api/auth/logout is rejected with 401 on protected routes', async () => {
    const api = await startApiServer();
    try {
      const token = (await api.login()).body.token;
      const out = await api.request<{ ok: boolean }>('/api/auth/logout', {
        method: 'POST',
        token,
      });
      expect(out.status).toBe(200);

      for (const p of ['/api/auth/me', '/api/medicines', '/api/bills/draft', '/api/settings']) {
        const res = await api.request<ApiErrorResponse>(p, { token });
        expect(res.status).toBe(401);
      }
    } finally {
      await api.stop();
    }
  });

  test('T5.2 resumeHeldBill conflicts with non-empty draft (409), replaces empty draft (200), and rejects non-HELD bills (409)', async () => {
    const api = await startApiServer();
    try {
      const token = (await api.login()).body.token;
      const [dolo] = await api.searchMedicines(token, 'Dolo 650');

      await api.request('/api/bills/draft/items', {
        method: 'POST',
        token,
        body: JSON.stringify({ medicineId: dolo.id, qty: 1, unitType: 'STRIP' }),
      });
      const held = await api.request<{ bill: BillWithItemsDto }>('/api/bills/draft/hold', {
        method: 'POST',
        token,
      });
      const heldId = held.body.bill.id;

      // Active non-empty draft -> 409 ACTIVE_DRAFT_EXISTS
      await api.request('/api/bills/draft/items', {
        method: 'POST',
        token,
        body: JSON.stringify({ medicineId: dolo.id, qty: 2, unitType: 'TABLET' }),
      });
      const conflict = await api.request<ApiErrorResponse>(`/api/bills/${heldId}/resume`, {
        method: 'POST',
        token,
      });
      expect(conflict.status).toBe(409);
      expect(conflict.body.error.code).toBe('ACTIVE_DRAFT_EXISTS');

      // Empty draft -> deleted & held bill resumed (200)
      await api.clearDraft(token);
      await api.request('/api/bills/draft', { method: 'POST', token });
      const resumed = await api.request<{ draft: BillWithItemsDto }>(`/api/bills/${heldId}/resume`, {
        method: 'POST',
        token,
      });
      expect(resumed.status).toBe(200);
      expect(resumed.body.draft.items[0].qtyUnits).toBe(15);

      // Finalize PAID -> resuming PAID bill returns 409 BILL_NOT_HELD
      await api.request('/api/bills/draft/finalize', {
        method: 'POST',
        token,
        body: JSON.stringify({ status: 'PAID' }),
      });
      const notHeld = await api.request<ApiErrorResponse>(`/api/bills/${heldId}/resume`, {
        method: 'POST',
        token,
      });
      expect(notHeld.status).toBe(409);
      expect(notHeld.body.error.code).toBe('BILL_NOT_HELD');
    } finally {
      await api.stop();
    }
  });

  test('T5.3 extreme numeric qty and discountAmount overflow inputs return 400 (never 500)', async () => {
    const api = await startApiServer();
    try {
      const token = (await api.login()).body.token;
      const [dolo] = await api.searchMedicines(token, 'Dolo 650');

      const addOverflow = await api.request<ApiErrorResponse>('/api/bills/draft/items', {
        method: 'POST',
        token,
        body: JSON.stringify({ medicineId: dolo.id, qty: 1e308, unitType: 'STRIP' }),
      });
      expect(addOverflow.status).toBe(400);

      await api.request('/api/bills/draft', { method: 'POST', token });
      const discOverflow = await api.request<ApiErrorResponse>('/api/bills/draft', {
        method: 'PATCH',
        token,
        body: JSON.stringify({ discountAmount: 1e308 }),
      });
      expect(discOverflow.status).toBe(400);
    } finally {
      await api.stop();
    }
  });

  test('T5.4 concurrent finalizeDraft requests never double-deduct stock', async () => {
    const api = await startApiServer();
    try {
      const token = (await api.login()).body.token;
      const [dolo] = await api.searchMedicines(token, 'Dolo 650');

      await api.request('/api/bills/draft/items', {
        method: 'POST',
        token,
        body: JSON.stringify({ medicineId: dolo.id, qty: 2, unitType: 'STRIP' }),
      });

      const [r1, r2] = await Promise.all([
        api.request('/api/bills/draft/finalize', {
          method: 'POST',
          token,
          body: JSON.stringify({ status: 'PAID', paymentMode: 'CASH' }),
        }),
        api.request('/api/bills/draft/finalize', {
          method: 'POST',
          token,
          body: JSON.stringify({ status: 'PAID', paymentMode: 'CASH' }),
        }),
      ]);
      expect([r1.status, r2.status].sort()).toEqual([200, 404]);

      const [after] = await api.searchMedicines(token, 'Dolo 650');
      const dl2600 = after.batches.find((b) => b.batchNo === 'DL2600')!;
      expect(dl2600.qtyUnits).toBe(15);
    } finally {
      await api.stop();
    }
  });
});

test.describe('Tier 5 — White-Box Adversarial Hardening (Web & Desktop)', () => {
  test('T5-W1 keyboard-only PIN login (0-9, Backspace, Escape, Enter), keypad Clear/Backspace, empty & MAX_PIN_LENGTH validation', async ({
    page,
  }) => {
    const api = await startApiServer({ includeWebDist: true });
    try {
      await page.goto(api.baseUrl);
      await expect(page.getByTestId('pin-login-screen')).toBeVisible();

      let loginRequests = 0;
      page.on('request', (req) => {
        if (req.url().includes('/api/auth/login')) loginRequests += 1;
      });
      await page.getByTestId('login-submit-button').click();
      await expect(page.getByTestId('pin-error')).toHaveText('Please enter your PIN');
      expect(loginRequests).toBe(0);

      await page.getByTestId('keypad-1').click();
      await page.getByTestId('keypad-2').click();
      await page.getByTestId('keypad-backspace').click();
      await expect(page.getByTestId('login-pin-input')).toHaveValue('1');
      await page.getByTestId('keypad-clear').click();
      await expect(page.getByTestId('login-pin-input')).toHaveValue('');

      await page.getByTestId('login-pin-input').fill('12ab34cd5678901234');
      await expect(page.getByTestId('login-pin-input')).toHaveValue('123456789012');

      await page.keyboard.press('Escape');
      await expect(page.getByTestId('login-pin-input')).toHaveValue('');
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());

      await page.keyboard.press('1');
      await page.keyboard.press('2');
      await page.keyboard.press('3');
      await page.keyboard.press('9');
      await page.keyboard.press('Backspace');
      await page.keyboard.press('4');
      await expect(page.getByTestId('login-pin-input')).toHaveValue('1234');

      const loginResPromise = page.waitForResponse(
        (r) => r.url().includes('/api/auth/login') && r.request().method() === 'POST',
      );
      await page.keyboard.press('Enter');
      expect((await loginResPromise).status()).toBe(200);
      await expect(page.getByTestId('pos-screen')).toBeVisible();
    } finally {
      await api.stop();
    }
  });

  test('T5-W2 [BUG-REPRO: BUG-W1] pressing Enter after clicking keypad digits submits login instead of re-entering focused digit', async ({
    page,
  }) => {
    const api = await startApiServer({ includeWebDist: true });
    try {
      await page.goto(api.baseUrl);
      await page.getByTestId('keypad-1').click();
      await page.getByTestId('keypad-2').click();
      await page.getByTestId('keypad-3').click();
      await page.getByTestId('keypad-4').click();

      const loginPromise = page.waitForResponse(
        (r) => r.url().includes('/api/auth/login') && r.request().method() === 'POST',
        { timeout: 3000 },
      );
      await page.keyboard.press('Enter');
      const res = await loginPromise;
      expect(res.status()).toBe(200);
      await expect(page.getByTestId('pos-screen')).toBeVisible();
    } finally {
      await api.stop();
    }
  });

  test('T5-W3 double-submit guard prevents concurrent /api/auth/login requests while verifying', async ({
    page,
  }) => {
    const api = await startApiServer({ includeWebDist: true });
    try {
      await page.goto(api.baseUrl);

      let loginRequestCount = 0;
      await page.route('**/api/auth/login', async (route) => {
        loginRequestCount += 1;
        await new Promise((r) => setTimeout(r, 250));
        await route.continue();
      });

      await page.getByTestId('login-pin-input').fill(DEFAULT_ADMIN_PIN);
      await page.evaluate(() => {
        const form = document.querySelector('form.login-form') as HTMLFormElement;
        form.requestSubmit();
        form.requestSubmit();
      });

      await expect(page.getByTestId('pos-screen')).toBeVisible();
      expect(loginRequestCount).toBe(1);
    } finally {
      await api.stop();
    }
  });

  test('T5-W4 rapid concurrent search cancels stale request via AbortController, plus /, F2, Clear & Enter-to-add shortcuts', async ({
    page,
  }) => {
    const api = await startApiServer({ includeWebDist: true });
    try {
      await page.goto(api.baseUrl);
      await loginViaPinUi(page);
      await expect(
        page.getByTestId('medicine-search-panel').locator('[data-testid^="medicine-row-"]').first(),
      ).toBeVisible();

      let abortedSearches = 0;
      page.on('requestfailed', (req) => {
        if (req.url().includes('/api/medicines')) abortedSearches += 1;
      });

      await page.route('**/api/medicines*', async (route) => {
        await new Promise((r) => setTimeout(r, 150));
        await route.continue();
      });

      const searchInput = page.getByTestId('medicine-search-input');
      await searchInput.fill('Dolo');
      await searchInput.press('Enter');
      await searchInput.fill('Pan');
      await searchInput.press('Enter');

      await expect(page.locator('[data-testid^="medicine-name-"]')).toHaveText(['Pan-D']);
      expect(abortedSearches).toBeGreaterThanOrEqual(1);
      await page.unroute('**/api/medicines*');

      await page.getByRole('button', { name: 'Clear', exact: true }).click();
      await expect(searchInput).toHaveValue('');
      await expect(page.locator('[data-testid^="medicine-row-"]')).toHaveCount(5);

      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      await page.keyboard.press('/');
      await expect(searchInput).toBeFocused();
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      await page.keyboard.press('F2');
      await expect(searchInput).toBeFocused();

      const firstMedId = Number(
        (await page.locator('[data-testid^="medicine-row-"]').first().getAttribute('data-testid'))!.replace(
          'medicine-row-',
          '',
        ),
      );
      let postCount = 0;
      page.on('request', (req) => {
        if (req.url().includes('/api/bills/draft/items') && req.method() === 'POST') postCount += 1;
      });
      for (const badQty of ['0', '-2', '1.5', '']) {
        await page.getByTestId(`search-qty-${firstMedId}`).fill(badQty);
        await page.getByTestId(`add-medicine-${firstMedId}`).click();
        await expect(page.getByTestId('pos-error-banner')).toContainText(
          'Quantity must be a positive whole number',
        );
        await page.getByRole('button', { name: 'Dismiss error' }).click();
      }
      expect(postCount).toBe(0);

      await page.getByTestId(`search-qty-${firstMedId}`).fill('1');
      const addP = page.waitForResponse(
        (r) => r.url().includes('/api/bills/draft/items') && r.request().method() === 'POST',
      );
      await page.getByTestId(`search-qty-${firstMedId}`).press('Enter');
      expect((await addP).status()).toBe(201);
      await expect(page.locator('[data-testid="bill-items-list"] [data-testid^="bill-item-"]')).toHaveCount(1);
    } finally {
      await api.stop();
    }
  });

  test('T5-W5 [BUG-REPRO: BUG-W2] typing multi-digit qty directly into item-qty-input preserves focus and commits full value once', async ({
    page,
  }) => {
    const api = await startApiServer({ includeWebDist: true });
    try {
      const token = (await api.login()).body.token;
      const [dolo] = await api.searchMedicines(token, 'Dolo 650');

      await page.goto(api.baseUrl);
      await loginViaPinUi(page);
      await expect(page.getByTestId('empty-bill-state')).toBeVisible();
      await addMedicineFromSearchUi(page, dolo.id, { unitType: 'TABLET', qty: 2 });

      const itemId = (await api.getDraft(token))!.items[0].id;
      const qtyInput = page.getByTestId(`item-qty-input-${itemId}`);

      const patchPayloads: string[] = [];
      page.on('request', (req) => {
        if (req.url().includes(`/api/bills/draft/items/${itemId}`) && req.method() === 'PATCH') {
          patchPayloads.push(req.postData() ?? '');
        }
      });

      await qtyInput.click();
      await qtyInput.press('Control+a');
      await qtyInput.pressSequentially('15', { delay: 10 });
      await qtyInput.blur();

      await expect(qtyInput).toHaveValue('15');
      await expect(page.getByTestId(`bill-item-${itemId}`)).toContainText('(15 units)');
      expect(patchPayloads).toEqual([JSON.stringify({ qty: 15 })]);
    } finally {
      await api.stop();
    }
  });

  test('T5-W6 [BUG-REPRO: BUG-W3] rapid double-click on add-medicine and item-qty-inc does not duplicate requests or lose increments', async ({
    page,
  }) => {
    const api = await startApiServer({ includeWebDist: true });
    try {
      const token = (await api.login()).body.token;
      const [dolo] = await api.searchMedicines(token, 'Dolo 650');

      await page.goto(api.baseUrl);
      await loginViaPinUi(page);
      await expect(page.getByTestId('empty-bill-state')).toBeVisible();
      await expect(page.getByTestId(`add-medicine-${dolo.id}`)).toBeVisible();
      await expect(page.getByTestId(`add-medicine-${dolo.id}`)).toBeEnabled();

      let postCount = 0;
      page.on('request', (req) => {
        if (req.url().includes('/api/bills/draft/items') && req.method() === 'POST') postCount += 1;
      });

      await page.evaluate((id) => {
        const btn = document.querySelector(`[data-testid="add-medicine-${id}"]`) as HTMLButtonElement;
        btn.click();
        btn.click();
      }, dolo.id);

      await expect
        .poll(async () => (await api.getDraft(token))?.items.length ?? 0, { timeout: 3000 })
        .toBeGreaterThanOrEqual(1);
      expect(postCount).toBe(1);
      expect((await api.getDraft(token))!.items.length).toBe(1);

      const itemId = (await api.getDraft(token))!.items[0].id;
      await expect(page.getByTestId(`item-qty-inc-${itemId}`)).toBeEnabled();
      let patchCount = 0;
      page.on('request', (req) => {
        if (req.url().includes(`/api/bills/draft/items/${itemId}`) && req.method() === 'PATCH') {
          patchCount += 1;
        }
      });

      await page.evaluate((id) => {
        const btn = document.querySelector(`[data-testid="item-qty-inc-${id}"]`) as HTMLButtonElement;
        btn.click();
        btn.click();
      }, itemId);

      await expect.poll(async () => (await api.getDraft(token))!.items[0].requestedQty).toBe(2);
      expect(patchCount).toBe(1);
    } finally {
      await api.stop();
    }
  });

  test('T5-W7 toggling TABLET <-> STRIP across FEFO batch stock boundary updates batch, and invalid/last-item removal behaves cleanly', async ({
    page,
  }) => {
    const api = await startApiServer({ includeWebDist: true });
    try {
      const token = (await api.login()).body.token;
      const [dolo] = await api.searchMedicines(token, 'Dolo 650');

      await page.goto(api.baseUrl);
      await loginViaPinUi(page);
      await expect(page.getByTestId('empty-bill-state')).toBeVisible();
      await addMedicineFromSearchUi(page, dolo.id, { unitType: 'TABLET', qty: 4 });

      const itemId = (await api.getDraft(token))!.items[0].id;
      await expect(page.getByTestId(`item-batch-${itemId}`)).toHaveText('DL2600');

      const qtyInput = page.getByTestId(`item-qty-input-${itemId}`);
      await qtyInput.fill('0');
      await qtyInput.blur();
      await expect(qtyInput).toHaveValue('4');

      const patchP = page.waitForResponse(
        (r) => r.url().includes(`/api/bills/draft/items/${itemId}`) && r.request().method() === 'PATCH',
      );
      await page.getByTestId(`item-unit-strip-${itemId}`).click();
      expect((await patchP).status()).toBe(200);
      await expect(page.getByTestId(`item-batch-${itemId}`)).toHaveText('DL2601');

      const delP = page.waitForResponse(
        (r) => r.url().includes(`/api/bills/draft/items/${itemId}`) && r.request().method() === 'DELETE',
      );
      await page.getByTestId(`item-remove-${itemId}`).click();
      expect((await delP).status()).toBe(200);
      await expect(page.getByTestId('empty-bill-state')).toBeVisible();
      await expect(page.getByTestId('clear-draft-button')).toBeDisabled();
    } finally {
      await api.stop();
    }
  });

  test('T5-W8 [BUG-REPRO: BUG-W4] UNIT item toggled to STRIP and back preserves UNIT rather than degrading to TABLET', async ({
    page,
  }) => {
    const api = await startApiServer({ includeWebDist: true });
    try {
      const token = (await api.login()).body.token;
      const [azithral] = await api.searchMedicines(token, 'Azithral 500');
      const addRes = await api.request<{ draft: { items: Array<{ id: number }> } }>(
        '/api/bills/draft/items',
        {
          method: 'POST',
          token,
          body: JSON.stringify({ medicineId: azithral.id, qty: 2, unitType: 'UNIT' }),
        },
      );
      const itemId = addRes.body.draft.items[0].id;

      await page.goto(api.baseUrl);
      await loginViaPinUi(page);
      await expect(page.getByTestId(`item-unit-tablet-${itemId}`)).toHaveText('UNIT');

      await Promise.all([
        page.waitForResponse((r) => r.url().includes(`/api/bills/draft/items/${itemId}`)),
        page.getByTestId(`item-unit-strip-${itemId}`).click(),
      ]);
      await expect(page.getByTestId(`item-unit-strip-${itemId}`)).toHaveAttribute('aria-pressed', 'true');
      await expect(page.getByTestId(`item-unit-tablet-${itemId}`)).toHaveText('UNIT');

      const [backRes] = await Promise.all([
        page.waitForResponse((r) => r.url().includes(`/api/bills/draft/items/${itemId}`)),
        page.getByTestId(`item-unit-tablet-${itemId}`).click(),
      ]);
      const body = (await backRes.json()) as { draft: { items: Array<{ unitType: string }> } };
      expect(body.draft.items[0].unitType).toBe('UNIT');
    } finally {
      await api.stop();
    }
  });

  test('T5-W9 [BUG-REPRO: BUG-W5] dismissing pos-error-banner after 409 conflict restores draft-save-status from Save failed', async ({
    page,
  }) => {
    const api = await startApiServer({ includeWebDist: true });
    try {
      const token = (await api.login()).body.token;
      const [dolo] = await api.searchMedicines(token, 'Dolo 650');

      await page.goto(api.baseUrl);
      await loginViaPinUi(page);
      await expect(page.getByTestId('empty-bill-state')).toBeVisible();

      await page.getByTestId(`search-qty-${dolo.id}`).fill('99');
      await Promise.all([
        page.waitForResponse((r) => r.url().includes('/api/bills/draft/items')),
        page.getByTestId(`add-medicine-${dolo.id}`).click(),
      ]);

      await expect(page.getByTestId('pos-error-banner')).toBeVisible();
      await expect(page.getByTestId('draft-save-status')).toHaveText('Save failed');

      await page.getByRole('button', { name: 'Dismiss error' }).click();
      await expect(page.getByTestId('pos-error-banner')).toBeHidden();
      await expect(page.getByTestId('draft-save-status')).toHaveText('Saved');
    } finally {
      await api.stop();
    }
  });

  test('T5-W10 mid-POS 401 invalidation (search/mutation) and reload with tampered session token clears session and returns to PinLoginScreen', async ({
    page,
  }) => {
    const api = await startApiServer({ includeWebDist: true });
    try {
      await page.goto(api.baseUrl);
      await loginViaPinUi(page);
      await expect(
        page.getByTestId('medicine-search-panel').locator('[data-testid^="medicine-row-"]').first(),
      ).toBeVisible();
      await expect(page.getByTestId('empty-bill-state')).toBeVisible();

      await page.evaluate(() => sessionStorage.setItem('1pill_auth_token', 'tampered.mid.pos'));
      const search401 = page.waitForResponse((r) => {
        if (r.request().method() !== 'GET') return false;
        try {
          const url = new URL(r.url());
          return url.pathname === '/api/medicines' && url.searchParams.get('q') === 'Pan';
        } catch {
          return false;
        }
      });
      const searchInput = page.getByTestId('medicine-search-input');
      await searchInput.fill('Pan');
      await searchInput.press('Enter');
      expect((await search401).status()).toBe(401);
      await expect(page.getByTestId('pin-login-screen')).toBeVisible();
      expect(await page.evaluate(() => sessionStorage.getItem('1pill_auth_token'))).toBeNull();

      await page.evaluate(() => sessionStorage.setItem('1pill_auth_token', 'tampered.reload'));
      const me401 = page.waitForResponse(
        (r) => r.request().method() === 'GET' && new URL(r.url()).pathname === '/api/auth/me',
      );
      await page.reload();
      expect((await me401).status()).toBe(401);
      await expect(page.getByTestId('pin-login-screen')).toBeVisible();
      expect(await page.evaluate(() => sessionStorage.getItem('1pill_auth_token'))).toBeNull();
    } finally {
      await api.stop();
    }
  });

  test('T5-D1 Electron preload bridge surface, sandbox isolation, process.getBuiltinModule polyfill & will-navigate blocking', async () => {
    const session = await launchElectronSession();
    try {
      const builtinCheck = await session.app.evaluate(() => ({
        hasFn: typeof process.getBuiltinModule === 'function',
        fsOk: Boolean((process.getBuiltinModule('fs') as { existsSync?: unknown })?.existsSync),
        nodeFsOk: Boolean((process.getBuiltinModule('node:fs') as { existsSync?: unknown })?.existsSync),
        fsPromisesOk: Boolean((process.getBuiltinModule('fs/promises') as { readFile?: unknown })?.readFile),
        unknownUndef: process.getBuiltinModule('nonexistent_module_123') === undefined,
      }));
      expect(builtinCheck).toEqual({
        hasFn: true,
        fsOk: true,
        nodeFsOk: true,
        fsPromisesOk: true,
        unknownUndef: true,
      });

      const bridgeCheck = await session.page.evaluate(async () => {
        const w = window as unknown as Record<string, unknown>;
        const bridge = w.desktopBridge as {
          platform: string;
          getRuntimeInfo: () => Promise<{ apiBaseUrl: string; appVersion: string; dataDir?: string }>;
        };
        const info = await bridge.getRuntimeInfo();
        return {
          hasBuffer: typeof w.Buffer !== 'undefined',
          hasGlobal: typeof w.global !== 'undefined',
          hasIpcRenderer: typeof w.ipcRenderer !== 'undefined',
          hasDirname: typeof w.__dirname !== 'undefined',
          platform: bridge.platform,
          info,
        };
      });
      expect(bridgeCheck.hasBuffer).toBe(false);
      expect(bridgeCheck.hasGlobal).toBe(false);
      expect(bridgeCheck.hasIpcRenderer).toBe(false);
      expect(bridgeCheck.hasDirname).toBe(false);
      expect(bridgeCheck.platform).toBe('win32');
      expect(bridgeCheck.info.apiBaseUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      expect(bridgeCheck.info.appVersion).toBe('1.0.0');
      expect(path.resolve((bridgeCheck.info as { dataDir?: string }).dataDir ?? '')).toBe(
        path.resolve(session.dataDir),
      );

      const originUrl = session.page.url();
      await session.page
        .evaluate(() => {
          window.location.href = 'https://example.com/';
        })
        .catch(() => {});
      await expect.poll(() => session.page.url()).toBe(originUrl);

      await session.page
        .evaluate(() => {
          window.location.href = 'file:///C:/Windows/win.ini';
        })
        .catch(() => {});
      await expect.poll(() => session.page.url()).toBe(originUrl);
    } finally {
      await session.close();
    }
  });

  test('T5-D2 [BUG-REPRO: BUG-D1] Electron renderer enforces Content-Security-Policy blocking inline script injection', async () => {
    const session = await launchElectronSession();
    try {
      const res = await session.page.request.get(session.page.url());
      const cspHeader = res.headers()['content-security-policy'];
      const hasCspMeta = await session.page.evaluate(() =>
        Boolean(document.querySelector('meta[http-equiv="Content-Security-Policy"]')),
      );
      expect(Boolean(cspHeader) || hasCspMeta).toBe(true);

      const inlineRan = await session.page.evaluate(() => {
        (window as unknown as { __cspProbe?: boolean }).__cspProbe = false;
        const s = document.createElement('script');
        s.textContent = 'window.__cspProbe = true;';
        document.head.appendChild(s);
        return Boolean((window as unknown as { __cspProbe?: boolean }).__cspProbe);
      });
      expect(inlineRan).toBe(false);
    } finally {
      await session.close();
    }
  });

  test('T5-D3 Electron launches cleanly with ONEPILL_DATA_DIR containing spaces and shuts down cleanly on window-all-closed', async () => {
    const baseTmp = createTempDataDir('1pill-d3-space-');
    const spacedDir = path.join(baseTmp, 'my clinic folder', 'sub dir');
    const session = await launchElectronSession({ dataDir: spacedDir, keepDataDir: true });
    const spawnedPids = session.childNodePids;
    try {
      expect(fs.existsSync(path.join(spacedDir, '1pill-pharmacy.db'))).toBe(true);
      expect(spawnedPids.length).toBe(1);

      const exitPromise = new Promise<number | null>((resolve) => {
        session.app.process().once('exit', (code) => resolve(code));
      });
      await session.page.close();
      const exitCode = await Promise.race([
        exitPromise,
        new Promise<'timeout'>((r) => setTimeout(() => r('timeout'), 6000)),
      ]);
      expect(exitCode).toBe(0);

      await expect
        .poll(
          () => listProjectApiNodeProcesses().filter((p) => spawnedPids.includes(p.ProcessId)).length,
          { timeout: 5000, intervals: [150] },
        )
        .toBe(0);
    } finally {
      await session.close({ deleteDataDir: false });
      await removeDirWithRetry(baseTmp);
    }
  });

  test('T5-D4 Electron exits non-zero cleanly on API spawn failure, missing entry, or premature API crash with zero orphans', async () => {
    const baseTmp = createTempDataDir('1pill-d4-fail-');
    const electronExe = resolveElectronExe();
    const crashEntry = path.join(baseTmp, 'crash-api.js');
    fs.writeFileSync(crashEntry, 'console.error("CRASH_TEST"); process.exit(42);', 'utf8');

    try {
      for (const extra of [
        { ONEPILL_NODE_PATH: path.join(baseTmp, 'missing-node.exe') },
        { ONEPILL_API_ENTRY: path.join(baseTmp, 'missing-api.js') },
        { ONEPILL_API_ENTRY: crashEntry },
      ]) {
        const env: Record<string, string> = {};
        for (const [k, v] of Object.entries(process.env)) {
          if (v !== undefined && k !== 'ELECTRON_RUN_AS_NODE') env[k] = v;
        }
        Object.assign(env, {
          ONEPILL_DATA_DIR: baseTmp,
          ONEPILL_NODE_PATH: process.execPath,
          ONEPILL_HEADLESS: '1',
          ...extra,
        });

        const child = spawn(electronExe, [DESKTOP_DIR], {
          env,
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
          shell: false,
        });
        const code = await new Promise<number | string>((resolve) => {
          const t = setTimeout(() => {
            spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true });
            resolve('timeout');
          }, 8000);
          child.once('exit', (c) => {
            clearTimeout(t);
            resolve(c ?? 'null');
          });
        });
        expect(code).toBe(1);
      }

      expect(listProjectApiNodeProcesses().length).toBe(0);
    } finally {
      await removeDirWithRetry(baseTmp);
    }
  });

  test('T5-D5 [BUG-REPRO: BUG-D2] unexpected mid-session API crash updates db-status-badge to SQLite: Offline', async () => {
    const session = await launchElectronSession();
    try {
      await loginViaPinUi(session.page);
      await expect(session.page.getByTestId('db-status-badge')).toHaveText('SQLite: Connected');

      const apiPid = session.childNodePids[0];
      spawnSync('taskkill', ['/PID', String(apiPid), '/T', '/F'], {
        shell: false,
        windowsHide: true,
      });

      await expect(session.page.getByTestId('db-status-badge')).toHaveText('SQLite: Offline', {
        timeout: 5000,
      });
    } finally {
      await session.close();
    }
  });

  test('T5-D6 production single-instance lock exits duplicate Electron instance and ensure-electron.mjs is idempotent', async () => {
    const baseTmp = createTempDataDir('1pill-d6-lock-');
    const appDataDir = path.join(baseTmp, 'appdata');
    fs.mkdirSync(appDataDir, { recursive: true });
    const electronExe = resolveElectronExe();

    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) {
      if (
        v !== undefined &&
        !['ELECTRON_RUN_AS_NODE', 'ONEPILL_DATA_DIR', 'DATA_DIR', 'DB_PATH'].includes(k)
      ) {
        env[k] = v;
      }
    }
    env.APPDATA = appDataDir;
    env.ONEPILL_NODE_PATH = process.execPath;
    env.ONEPILL_HEADLESS = '1';

    const app1 = await electron.launch({
      executablePath: electronExe,
      args: [DESKTOP_DIR, `--user-data-dir=${appDataDir}`],
      env,
      timeout: 30_000,
    });
    try {
      const p1 = await app1.firstWindow({ timeout: 30_000 });
      await expect(p1.getByTestId('pin-login-screen')).toBeVisible();

      const dup = spawn(electronExe, [DESKTOP_DIR, `--user-data-dir=${appDataDir}`], {
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        shell: false,
      });
      const dupCode = await new Promise<number | string>((resolve) => {
        const t = setTimeout(() => {
          spawnSync('taskkill', ['/PID', String(dup.pid), '/T', '/F'], { windowsHide: true });
          resolve('timeout');
        }, 8000);
        dup.once('exit', (c) => {
          clearTimeout(t);
          resolve(c ?? 'null');
        });
      });
      expect(dupCode).toBe(0);

      const ensureRes = spawnSync(
        process.execPath,
        [path.join(REPO_ROOT, 'scripts', 'ensure-electron.mjs')],
        { cwd: REPO_ROOT, encoding: 'utf8', windowsHide: true },
      );
      expect(ensureRes.status).toBe(0);
    } finally {
      await app1.close().catch(() => {});
      await removeDirWithRetry(baseTmp);
    }
  });
});
