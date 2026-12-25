import { expect, test } from '@playwright/test';
import type { ApiErrorResponse, BillWithItemsDto, VoiceCommandResponse } from '@1pill/shared';
import { startApiServer } from '../helpers/apiProcess';
import { queryAll, queryOne } from '../helpers/dbInspector';
import {
  launchElectronSession,
  listProjectApiNodeProcesses,
  listProjectVoiceWorkerProcesses,
} from '../helpers/electronApp';
import { addMedicineFromSearchUi, loginViaPinUi } from '../helpers/uiActions';

interface DesktopRuntimeInfo {
  apiBaseUrl: string;
  appVersion: string;
  dataDir: string;
  voiceWorkerUrl?: string | null;
  voiceWorkerStatus?: 'starting' | 'online' | 'unavailable' | 'offline';
}

async function getDesktopRuntimeInfo(
  page: import('@playwright/test').Page,
): Promise<DesktopRuntimeInfo> {
  return page.evaluate(async () => {
    const w = window as unknown as {
      desktopBridge?: { getRuntimeInfo: () => Promise<DesktopRuntimeInfo> };
    };
    if (!w.desktopBridge) {
      throw new Error('desktopBridge is not defined on window');
    }
    return w.desktopBridge.getRuntimeInfo();
  });
}

test.describe('Milestone 3 — Voice POS, Settings, Held Bills & Desktop Integration', () => {
  test('M3-E2E-1 POS Voice Status badge and SQLite-backed Voice & Speaker Settings persistence across reload and re-login (zero localStorage)', async ({
    page,
  }) => {
    const api = await startApiServer({ includeWebDist: true });
    try {
      await page.goto(api.baseUrl);
      await loginViaPinUi(page);

      // 1. POS Voice Status badge in pos-header
      const voiceBadge = page.getByTestId('pos-header').getByTestId('voice-status-badge');
      await expect(voiceBadge).toBeVisible();
      await expect(voiceBadge).toHaveAttribute('data-voice-state', 'idle');
      await expect(voiceBadge).toContainText('Voice: Idle');

      // 2. Navigate to Voice & Speaker tab and verify controls
      await page.getByTestId('nav-voice-settings-tab').click();
      await expect(page.getByTestId('voice-settings-page')).toBeVisible();

      const voiceChimeBtn = page.getByTestId('speaker-mode-voice-chime');
      const chimeOnlyBtn = page.getByTestId('speaker-mode-chime-only');
      const muteTotalsBtn = page.getByTestId('speaker-mode-mute-totals');
      const modelSelect = page.getByTestId('whisper-model-select');
      const micSelect = page.getByTestId('microphone-select');
      const duckBtn = page.getByTestId('test-speaker-ducking-btn');

      await expect(voiceChimeBtn).toBeVisible();
      await expect(chimeOnlyBtn).toBeVisible();
      await expect(muteTotalsBtn).toBeVisible();
      await expect(modelSelect).toBeVisible();
      await expect(micSelect).toBeVisible();
      await expect(duckBtn).toBeVisible();

      // Wait for initial SQLite hydration to finish
      await expect(chimeOnlyBtn).toBeEnabled();
      await expect(modelSelect).toBeEnabled();

      // Verify all 4 Whisper model options
      const modelOptionValues = await modelSelect
        .locator('option')
        .evaluateAll((opts) => opts.map((o) => (o as HTMLOptionElement).value));
      expect(modelOptionValues).toEqual(['base', 'small', 'medium', 'large-v3-turbo']);

      // Toggle speaker mode to Chime Only
      const patchModePromise = page.waitForResponse(
        (res) => res.url().includes('/api/settings') && res.request().method() === 'PATCH',
      );
      await chimeOnlyBtn.click();
      expect((await patchModePromise).status()).toBe(200);
      await expect(chimeOnlyBtn).toHaveAttribute('aria-pressed', 'true');
      await expect(voiceChimeBtn).toHaveAttribute('aria-pressed', 'false');
      await expect(muteTotalsBtn).toHaveAttribute('aria-pressed', 'false');
      await expect(modelSelect).toBeEnabled();

      // Change Whisper model to medium
      const patchModelPromise = page.waitForResponse(
        (res) => res.url().includes('/api/settings') && res.request().method() === 'PATCH',
      );
      await modelSelect.selectOption('medium');
      expect((await patchModelPromise).status()).toBe(200);
      await expect(modelSelect).toHaveValue('medium');
      await expect(duckBtn).toBeEnabled();

      // Click Test Speaker Ducking and verify structured non-error status
      const duckPromise = page.waitForResponse(
        (res) =>
          res.url().includes('/api/voice/test-speaker-ducking') &&
          res.request().method() === 'POST',
      );
      await duckBtn.click();
      expect((await duckPromise).status()).toBe(200);

      const statusBanner = page.getByTestId('voice-settings-status');
      await expect(statusBanner).toBeVisible();
      await expect(statusBanner).toHaveAttribute('role', 'status');
      await expect(statusBanner).not.toHaveClass(/import-alert--error/);
      const statusText = (await statusBanner.textContent()) ?? '';
      expect(statusText.trim().length).toBeGreaterThan(0);

      // Zero localStorage check
      expect(await page.evaluate(() => window.localStorage.length)).toBe(0);

      // Reload page, re-open Voice & Speaker, verify SQLite persistence
      await page.reload();
      await expect(page.getByTestId('pos-screen')).toBeVisible();
      await page.getByTestId('nav-voice-settings-tab').click();
      await expect(page.getByTestId('speaker-mode-chime-only')).toBeEnabled();
      await expect(page.getByTestId('speaker-mode-chime-only')).toHaveAttribute(
        'aria-pressed',
        'true',
      );
      await expect(page.getByTestId('whisper-model-select')).toHaveValue('medium');

      // Also verify after full logout -> PIN re-login
      await page.getByTestId('logout-button').click();
      await loginViaPinUi(page);
      await page.getByTestId('nav-voice-settings-tab').click();
      await expect(page.getByTestId('speaker-mode-chime-only')).toBeEnabled();
      await expect(page.getByTestId('speaker-mode-chime-only')).toHaveAttribute(
        'aria-pressed',
        'true',
      );
      await expect(page.getByTestId('whisper-model-select')).toHaveValue('medium');

      // Verify persisted rows in SQLite settings table
      const settingRows = queryAll<{ key: string; value: string }>(
        api.dbPath,
        "SELECT key, value FROM settings WHERE key IN ('voice_speaker_mode', 'voice_whisper_model') ORDER BY key ASC",
      );
      expect(settingRows).toEqual([
        { key: 'voice_speaker_mode', value: 'CHIME_ONLY' },
        { key: 'voice_whisper_model', value: 'medium' },
      ]);
      expect(await page.evaluate(() => window.localStorage.length)).toBe(0);
    } finally {
      await api.stop();
    }
  });

  test('M3-E2E-2 Held Bills flow: Hold draft, 409 ACTIVE_DRAFT_EXISTS conflict guard without losing draft, Clear and Resume', async ({
    page,
  }) => {
    const api = await startApiServer({ includeWebDist: true });
    try {
      const token = (await api.login()).body.token;
      const [dolo] = await api.searchMedicines(token, 'Dolo 650');
      const [panD] = await api.searchMedicines(token, 'Pan-D');

      await page.goto(api.baseUrl);
      await loginViaPinUi(page);
      await expect(page.getByTestId('empty-bill-state')).toBeVisible();
      await expect(page.getByTestId('empty-held-bills')).toBeVisible();

      // Add Dolo 650 to draft
      await addMedicineFromSearchUi(page, dolo.id, { unitType: 'STRIP', qty: 1 });
      await expect(page.getByTestId('bill-items-list')).toContainText('Dolo 650');

      const draftBeforeHold = await api.getDraft(token);
      expect(draftBeforeHold).not.toBeNull();
      const heldBillId = draftBeforeHold!.id;

      // Hold Bill -> draft becomes empty and held-bill-row-<id> appears
      const holdPromise = page.waitForResponse(
        (res) =>
          res.url().includes('/api/bills/draft/hold') &&
          res.request().method() === 'POST',
      );
      await page.getByTestId('hold-bill-button').click();
      expect((await holdPromise).status()).toBe(200);

      await expect(page.getByTestId('empty-bill-state')).toBeVisible();
      const heldPanel = page.getByTestId('held-bills-panel');
      await expect(heldPanel.getByTestId(`held-bill-row-${heldBillId}`)).toBeVisible();
      await expect(heldPanel.getByTestId(`resume-held-bill-${heldBillId}`)).toBeVisible();

      // Add Pan-D to a new draft
      await addMedicineFromSearchUi(page, panD.id, { unitType: 'STRIP', qty: 1 });
      await expect(page.getByTestId('bill-items-list')).toContainText('Pan-D');

      // Try resuming held bill -> 409 ACTIVE_DRAFT_EXISTS in pos-error-banner without losing current draft
      const resumeConflictPromise = page.waitForResponse(
        (res) =>
          res.url().includes(`/api/bills/${heldBillId}/resume`) &&
          res.request().method() === 'POST',
      );
      await heldPanel.getByTestId(`resume-held-bill-${heldBillId}`).click();
      const conflictRes = await resumeConflictPromise;
      expect(conflictRes.status()).toBe(409);
      const conflictBody = (await conflictRes.json()) as ApiErrorResponse;
      expect(conflictBody.error.code).toBe('ACTIVE_DRAFT_EXISTS');

      await expect(page.getByTestId('pos-error-banner')).toBeVisible();
      await expect(page.getByTestId('pos-error-banner')).toContainText(
        'Cannot resume a held bill while a non-empty draft bill is active',
      );
      await expect(page.getByTestId('bill-items-list')).toContainText('Pan-D');

      // Clear active draft, then resume held bill
      const clearPromise = page.waitForResponse(
        (res) =>
          res.url().endsWith('/api/bills/draft') && res.request().method() === 'DELETE',
      );
      await page.getByTestId('clear-draft-button').click();
      expect((await clearPromise).status()).toBe(200);
      await expect(page.getByTestId('empty-bill-state')).toBeVisible();

      const resumeOkPromise = page.waitForResponse(
        (res) =>
          res.url().includes(`/api/bills/${heldBillId}/resume`) &&
          res.request().method() === 'POST',
      );
      await heldPanel.getByTestId(`resume-held-bill-${heldBillId}`).click();
      const resumedRes = await resumeOkPromise;
      expect(resumedRes.status()).toBe(200);
      const resumedBody = (await resumedRes.json()) as { draft: BillWithItemsDto };
      expect(resumedBody.draft.id).toBe(heldBillId);

      // Original Dolo 650 draft restored and removed from held-bills-panel
      await expect(page.getByTestId('bill-items-list')).toContainText('Dolo 650');
      await expect(page.getByTestId('bill-items-list')).not.toContainText('Pan-D');
      await expect(heldPanel.getByTestId(`held-bill-row-${heldBillId}`)).toHaveCount(0);
      await expect(page.getByTestId('empty-held-bills')).toBeVisible();
    } finally {
      await api.stop();
    }
  });

  test('M3-E2E-3 Voice Command simulator + Self-Learning Replacement updates SQLite voice_aliases and subsequent voice hits learned alias', async ({
    page,
  }) => {
    const api = await startApiServer({ includeWebDist: true });
    try {
      const token = (await api.login()).body.token;
      const [panD] = await api.searchMedicines(token, 'Pan-D');

      await page.goto(api.baseUrl);
      await loginViaPinUi(page);

      // Submit voice command via Voice & Speaker simulator
      await page.getByTestId('nav-voice-settings-tab').click();
      await expect(page.getByTestId('voice-settings-page')).toBeVisible();

      await page.getByTestId('voice-command-input').fill('bill add 2 strips dolo 650');
      const cmd1Promise = page.waitForResponse(
        (res) =>
          res.url().includes('/api/voice/command') && res.request().method() === 'POST',
      );
      await page.getByTestId('voice-command-submit-btn').click();
      const cmd1Res = await cmd1Promise;
      expect(cmd1Res.status()).toBe(200);
      const cmd1Body = (await cmd1Res.json()) as VoiceCommandResponse;
      expect(cmd1Body.status).toBe('EXECUTED');
      expect(cmd1Body.addedItems?.length).toBe(1);
      const voiceItemId = cmd1Body.addedItems![0].id;

      await expect(page.getByTestId('voice-command-feedback')).toContainText('Dolo 650');

      // Return to POS tab and verify voice tag & replace button
      await page.getByTestId('nav-pos-tab').click();
      await expect(page.getByTestId(`item-voice-tag-${voiceItemId}`)).toBeVisible();
      await expect(page.getByTestId(`item-voice-tag-${voiceItemId}`)).toContainText('dolo 650');
      await expect(page.getByTestId(`item-replace-${voiceItemId}`)).toBeVisible();

      // Click Replace -> verify replace-mode-banner -> pick Pan-D
      await page.getByTestId(`item-replace-${voiceItemId}`).click();
      await expect(page.getByTestId('replace-mode-banner')).toBeVisible();
      await expect(page.getByTestId('replace-mode-banner')).toContainText('dolo 650');

      await expect(page.getByTestId(`add-medicine-${panD.id}`)).toHaveText('Replace');
      const aliasPromise = page.waitForResponse(
        (res) =>
          res.url().includes('/api/voice/aliases') && res.request().method() === 'POST',
      );
      await page.getByTestId(`add-medicine-${panD.id}`).click();
      expect((await aliasPromise).status()).toBe(201);

      await expect(page.getByTestId('voice-alias-learned-banner')).toBeVisible();
      await expect(page.getByTestId('voice-alias-learned-banner')).toContainText(
        'Learned: "dolo 650"',
      );
      await expect(page.getByTestId('voice-alias-learned-banner')).toContainText('Pan-D');

      // Cart updated to Pan-D
      await expect(page.getByTestId('bill-items-list')).toContainText('Pan-D');
      await expect(page.getByTestId('bill-items-list')).not.toContainText('Dolo 650');

      // Inspect SQLite voice_aliases table directly
      const learnedRow = queryOne<{
        alias: string;
        medicine_id: number;
        medicine_name: string;
        default_unit_type: string | null;
        confidence_boost: number;
      }>(
        api.dbPath,
        `SELECT va.alias, va.medicine_id, m.name AS medicine_name, va.default_unit_type, va.confidence_boost
         FROM voice_aliases va
         INNER JOIN medicines m ON m.id = va.medicine_id
         WHERE LOWER(va.alias) = LOWER(?)`,
        ['dolo 650'],
      );
      expect(learnedRow).toBeDefined();
      expect(learnedRow!.medicine_id).toBe(panD.id);
      expect(learnedRow!.medicine_name).toBe('Pan-D');
      expect(learnedRow!.confidence_boost).toBeGreaterThanOrEqual(1.5);

      // Submit "add 1 strip dolo 650" and verify it hits the learned alias (Pan-D)
      await page.getByTestId('nav-voice-settings-tab').click();
      await page.getByTestId('voice-command-input').fill('add 1 strip dolo 650');
      const cmd2Promise = page.waitForResponse(
        (res) =>
          res.url().includes('/api/voice/command') && res.request().method() === 'POST',
      );
      await page.getByTestId('voice-command-submit-btn').click();
      const cmd2Res = await cmd2Promise;
      expect(cmd2Res.status()).toBe(200);
      const cmd2Body = (await cmd2Res.json()) as VoiceCommandResponse;
      expect(cmd2Body.status).toBe('EXECUTED');
      expect(cmd2Body.matchedMedicine?.id).toBe(panD.id);
      expect(cmd2Body.matchedMedicine?.name).toBe('Pan-D');
      await expect(page.getByTestId('voice-command-feedback')).toContainText(
        'Added 1 strip Pan-D',
      );

      // Verify cart now has 45 units (3 strips) of Pan-D and zero localStorage
      await page.getByTestId('nav-pos-tab').click();
      await expect(page.getByTestId('bill-item-count')).toContainText('45 units');
      expect(await page.evaluate(() => window.localStorage.length)).toBe(0);
    } finally {
      await api.stop();
    }
  });

  test('M3-E2E-4 Electron desktop + live Python FastAPI voice-worker health, speaker ducking, and clean exit with zero node/python orphans', async () => {
    expect(listProjectApiNodeProcesses().length).toBe(0);
    expect(listProjectVoiceWorkerProcesses().length).toBe(0);

    const session = await launchElectronSession();
    try {
      // Check runtime info shows voiceWorkerStatus (starting/online) & voiceWorkerUrl
      const initialRuntime = await getDesktopRuntimeInfo(session.page);
      expect(['starting', 'online']).toContain(initialRuntime.voiceWorkerStatus);
      expect(initialRuntime.voiceWorkerUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

      // Wait for voice-worker to finish startup and become online
      await expect
        .poll(
          async () => (await getDesktopRuntimeInfo(session.page)).voiceWorkerStatus,
          { timeout: 25_000, intervals: [200] },
        )
        .toBe('online');

      // Direct FastAPI /health check
      const healthRes = await fetch(`${initialRuntime.voiceWorkerUrl}/health`);
      expect(healthRes.status).toBe(200);
      const healthJson = (await healthRes.json()) as {
        ok: boolean;
        status: string;
        state: string;
      };
      expect(healthJson.ok).toBe(true);
      expect(healthJson.status).toBe('ok');

      // Login via PIN and verify POS + Voice Settings end-to-end ducking
      await loginViaPinUi(session.page);
      const voiceBadge = session.page.getByTestId('voice-status-badge');
      await expect(voiceBadge).toBeVisible();
      await expect(voiceBadge).toContainText('Voice: Idle');
      await expect(voiceBadge).toHaveAttribute('data-worker-available', 'true');

      await session.page.getByTestId('nav-voice-settings-tab').click();
      await expect(session.page.getByTestId('voice-settings-page')).toBeVisible();
      await expect(session.page.getByTestId('voice-settings-page')).toContainText(
        'Worker: Online',
      );
      await expect(session.page.getByTestId('test-speaker-ducking-btn')).toBeEnabled();

      const duckResPromise = session.page.waitForResponse(
        (res) =>
          res.url().includes('/api/voice/test-speaker-ducking') &&
          res.request().method() === 'POST',
      );
      await session.page.getByTestId('test-speaker-ducking-btn').click();
      const duckRes = await duckResPromise;
      expect(duckRes.status()).toBe(200);
      const duckJson = (await duckRes.json()) as {
        ok: boolean;
        workerAvailable: boolean;
        restored: boolean;
      };
      expect(duckJson.ok).toBe(true);
      expect(duckJson.workerAvailable).toBe(true);
      expect(duckJson.restored).toBe(true);

      const statusBanner = session.page.getByTestId('voice-settings-status');
      await expect(statusBanner).toHaveAttribute('role', 'status');
      await expect(statusBanner).toContainText('Speaker ducking test passed');
      expect(await session.page.evaluate(() => window.localStorage.length)).toBe(0);
    } finally {
      await session.close();
    }

    // Zero orphan node.exe and zero orphan python.exe
    await expect
      .poll(() => listProjectApiNodeProcesses().length, { timeout: 5000, intervals: [150] })
      .toBe(0);
    await expect
      .poll(() => listProjectVoiceWorkerProcesses().length, {
        timeout: 5000,
        intervals: [150],
      })
      .toBe(0);
  });

  test('M3-E2E-5 Electron desktop with ONEPILL_DISABLE_VOICE_WORKER=1 boots gracefully with voiceWorkerStatus unavailable and zero orphans', async () => {
    const session = await launchElectronSession({
      extraEnv: { ONEPILL_DISABLE_VOICE_WORKER: '1' },
    });
    try {
      const runtime = await getDesktopRuntimeInfo(session.page);
      expect(runtime.voiceWorkerStatus).toBe('unavailable');
      expect(runtime.voiceWorkerUrl).toBeNull();
      expect(listProjectVoiceWorkerProcesses().length).toBe(0);

      await loginViaPinUi(session.page);
      await expect(session.page.getByTestId('db-status-badge')).toHaveText(
        'SQLite: Connected',
      );
      const voiceBadge = session.page.getByTestId('voice-status-badge');
      await expect(voiceBadge).toBeVisible();
      await expect(voiceBadge).toContainText('Voice: Idle');
      await expect(voiceBadge).toHaveAttribute('data-worker-available', 'false');

      // Voice settings & offline command simulator still work gracefully via SQLite
      await session.page.getByTestId('nav-voice-settings-tab').click();
      await expect(session.page.getByTestId('speaker-mode-voice-chime')).toBeEnabled();
      await session.page.getByTestId('voice-command-input').fill('bill add 1 strip dolo 650');
      const cmdPromise = session.page.waitForResponse(
        (res) =>
          res.url().includes('/api/voice/command') && res.request().method() === 'POST',
      );
      await session.page.getByTestId('voice-command-submit-btn').click();
      expect((await cmdPromise).status()).toBe(200);
      await expect(session.page.getByTestId('voice-command-feedback')).toContainText(
        'Added 1 strip Dolo 650',
      );
    } finally {
      await session.close();
    }

    await expect
      .poll(() => listProjectApiNodeProcesses().length, { timeout: 5000, intervals: [150] })
      .toBe(0);
    await expect
      .poll(() => listProjectVoiceWorkerProcesses().length, {
        timeout: 5000,
        intervals: [150],
      })
      .toBe(0);
  });
});
