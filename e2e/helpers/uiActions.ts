import { expect, type Page } from '@playwright/test';
import type { UnitType } from '@1pill/shared';
import { DEFAULT_ADMIN_PIN } from './constants';

export async function loginViaPinUi(
  page: Page,
  pin = DEFAULT_ADMIN_PIN,
  username?: string,
): Promise<void> {
  await expect(page.getByTestId('pin-login-screen')).toBeVisible();
  if (username !== undefined) {
    await page.getByTestId('login-username-input').fill(username);
  }
  await page.getByTestId('login-pin-input').fill(pin);
  const loginResPromise = page.waitForResponse(
    (res) => res.url().includes('/api/auth/login') && res.request().method() === 'POST',
  );
  await page.getByTestId('login-submit-button').click();
  await loginResPromise;
  await expect(page.getByTestId('pos-screen')).toBeVisible();
}

export async function searchMedicineInUi(
  page: Page,
  query: string,
): Promise<void> {
  const input = page.getByTestId('medicine-search-input');
  const expectedQ = query.trim();
  const searchPromise = page.waitForResponse((res) => {
    if (res.request().method() !== 'GET') {
      return false;
    }
    try {
      const url = new URL(res.url());
      return (
        url.pathname === '/api/medicines' &&
        (url.searchParams.get('q') ?? '') === expectedQ
      );
    } catch {
      return false;
    }
  });
  if ((await input.inputValue()) === query) {
    await input.press('Enter');
  } else {
    await input.fill(query);
  }
  await searchPromise;
}

export async function addMedicineFromSearchUi(
  page: Page,
  medicineId: number,
  options: { unitType?: UnitType; qty?: number } = {},
): Promise<void> {
  const unitType = options.unitType ?? 'STRIP';
  const qty = options.qty ?? 1;

  if (unitType === 'STRIP') {
    await page.getByTestId(`search-unit-strip-${medicineId}`).click();
  } else {
    await page.getByTestId(`search-unit-tablet-${medicineId}`).click();
  }

  await page.getByTestId(`search-qty-${medicineId}`).fill(String(qty));

  const addResPromise = page.waitForResponse(
    (res) =>
      res.url().includes('/api/bills/draft/items') &&
      res.request().method() === 'POST',
  );
  await page.getByTestId(`add-medicine-${medicineId}`).click();
  await addResPromise;
}

export function parseRupeeAmount(text: string): number {
  const cleaned = text.replace(/[^0-9.-]/g, '');
  const parsed = Number.parseFloat(cleaned);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Could not parse rupee amount from "${text}"`);
  }
  return parsed;
}
