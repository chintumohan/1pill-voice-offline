import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from '@playwright/test';
import { startApiServer, type ApiServerHandle } from '../helpers/apiProcess';
import { loginViaPinUi } from '../helpers/uiActions';

test.describe('Milestone 2 — Bulk Distributor Stock Import E2E', () => {
  let api: ApiServerHandle;

  test.beforeAll(async () => {
    api = await startApiServer();
  });

  test.afterAll(async () => {
    await api.stop();
  });

  test('uploads sample-distributor-bill.csv, saves template, previews flags, confirms atomic import, and updates POS + medicine_vocab.txt', async ({
    page,
  }) => {
    await page.goto(api.baseUrl);
    await loginViaPinUi(page);

    // Navigate to Import Stock page
    await page.getByTestId('nav-import-tab').click();
    await expect(page.getByTestId('import-stock-page')).toBeVisible();

    // Upload sample-distributor-bill.csv from repo root
    const sampleCsvPath = path.resolve(
      __dirname,
      '..',
      '..',
      'sample-distributor-bill.csv',
    );
    await page.getByTestId('import-file-input').setInputFiles(sampleCsvPath);

    // Column mapping section should appear
    await expect(page.getByTestId('column-mapping-section')).toBeVisible();

    // Save template as "Sri Balaji Pharma"
    await page.getByTestId('template-name-input').fill('Sri Balaji Pharma');
    await page.getByTestId('save-template-btn').click();
    await expect(page.getByTestId('import-info-banner')).toContainText(
      'Sri Balaji Pharma',
    );

    // Generate preview table
    await page.getByTestId('preview-import-btn').click();
    await expect(page.getByTestId('import-preview-table')).toBeVisible();

    // Verify flags: Row 1 (Dolo 650) has Price Change; Row 2 (Calpol 500) is New
    const row1 = page.getByTestId('preview-row-1');
    await expect(row1).toContainText('Price Change');
    const row2 = page.getByTestId('preview-row-2');
    await expect(row2).toContainText('New');

    // Confirm atomic import
    await page.getByTestId('confirm-import-btn').click();
    await expect(page.getByTestId('import-success-banner')).toContainText(
      'Import Complete:',
    );

    // Verify medicine_vocab.txt exists next to SQLite DB
    const vocabPath = path.join(path.dirname(api.dbPath), 'medicine_vocab.txt');
    expect(fs.existsSync(vocabPath)).toBe(true);
    const vocabText = fs.readFileSync(vocabPath, 'utf8');
    expect(vocabText).toContain('Calpol 500');
    expect(vocabText).toContain('strip');
    expect(vocabText).toContain('patta');

    // Switch back to POS Billing and search for newly imported Calpol 500
    await page.getByTestId('nav-pos-tab').click();
    await page.getByTestId('medicine-search-input').fill('Calpol 500');
    await expect(page.locator('.search-results-list')).toContainText(
      'Calpol 500',
    );
  });
});
