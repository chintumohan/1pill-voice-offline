import { fromPaise, toPaise } from './pricing';
import type {
  StockImportColumnMapping,
  StockImportFieldKey,
} from './types';

export interface StockImportFieldMeta {
  key: StockImportFieldKey;
  label: string;
  required: boolean;
}

export const STOCK_IMPORT_FIELDS: readonly StockImportFieldMeta[] = [
  { key: 'itemName', label: 'Item Name', required: true },
  { key: 'saltComposition', label: 'Salt / Composition', required: false },
  { key: 'manufacturer', label: 'Manufacturer', required: false },
  { key: 'batchNo', label: 'Batch No', required: true },
  { key: 'expiryDate', label: 'Expiry Date', required: true },
  { key: 'packSize', label: 'Pack Size', required: true },
  { key: 'qty', label: 'Qty', required: true },
  { key: 'freeQty', label: 'Free Qty', required: false },
  { key: 'mrp', label: 'MRP', required: true },
  { key: 'ptr', label: 'PTR', required: false },
  { key: 'gstPercent', label: 'GST %', required: false },
  { key: 'hsnCode', label: 'HSN Code', required: false },
] as const;

export const NEAR_EXPIRY_DAYS = 90;

export const DEFAULT_VOICE_DOSAGE_TERMS: readonly string[] = [
  'strip',
  'patta',
  'tablet',
  'goli',
  'syrup',
  'mg',
  'ml',
];

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
  if (
    !Number.isInteger(year) ||
    !Number.isInteger(month) ||
    !Number.isInteger(day) ||
    year < 1900 ||
    year > 2200 ||
    month < 1 ||
    month > 12 ||
    day < 1
  ) {
    return false;
  }
  const probe = new Date(Date.UTC(year, month - 1, day));
  return (
    probe.getUTCFullYear() === year &&
    probe.getUTCMonth() === month - 1 &&
    probe.getUTCDate() === day
  );
}

function formatIsoUtc(year: number, month: number, day: number): string | null {
  if (!isValidCalendarDate(year, month, day)) {
    return null;
  }
  return `${String(year).padStart(4, '0')}-${pad2(month)}-${pad2(day)}`;
}

function lastDayOfMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/**
 * Parses common Indian distributor & Excel expiry date formats into `YYYY-MM-DD`:
 * - `YYYY-MM-DD` or `YYYY/MM/DD`
 * - `DD/MM/YYYY` or `DD-MM-YYYY`
 * - `MM/YYYY` or `MM-YYYY` (resolves to the last day of that month)
 * - Excel serial date numbers (e.g. `46000`)
 * - `Date` instances
 */
export function parseExpiryDate(raw: unknown): string | null {
  if (raw === null || raw === undefined) {
    return null;
  }

  if (raw instanceof Date) {
    if (Number.isNaN(raw.getTime())) {
      return null;
    }
    return formatIsoUtc(
      raw.getUTCFullYear(),
      raw.getUTCMonth() + 1,
      raw.getUTCDate(),
    );
  }

  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw < 1 || raw > 2958465) {
      return null;
    }
    // Excel epoch (1899-12-30 UTC handles Excel's 1900 leap-year bug for dates >= 1900-03-01)
    const excelEpochMs = Date.UTC(1899, 11, 30);
    const utcMs = excelEpochMs + Math.floor(raw) * 86_400_000;
    const d = new Date(utcMs);
    return formatIsoUtc(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate());
  }

  const text = String(raw).trim();
  if (!text) {
    return null;
  }

  // Pure numeric string -> treat as Excel serial date if >= 10000
  if (/^\d{5,7}(\.\d+)?$/.test(text)) {
    return parseExpiryDate(Number(text));
  }

  // YYYY-MM-DD or YYYY/MM/DD
  const isoMatch = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/.exec(text);
  if (isoMatch) {
    return formatIsoUtc(
      Number(isoMatch[1]),
      Number(isoMatch[2]),
      Number(isoMatch[3]),
    );
  }

  // DD/MM/YYYY or DD-MM-YYYY
  const dmyMatch = /^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/.exec(text);
  if (dmyMatch) {
    return formatIsoUtc(
      Number(dmyMatch[3]),
      Number(dmyMatch[2]),
      Number(dmyMatch[1]),
    );
  }

  // MM/YYYY or MM-YYYY -> last day of month
  const myMatch = /^(\d{1,2})[-/](\d{4})$/.exec(text);
  if (myMatch) {
    const month = Number(myMatch[1]);
    const year = Number(myMatch[2]);
    if (month < 1 || month > 12 || year < 1900 || year > 2200) {
      return null;
    }
    return formatIsoUtc(year, month, lastDayOfMonth(year, month));
  }

  return null;
}

export function calculateImportedQtyUnits(
  qty: number,
  freeQty: number,
  packSize: number,
): number {
  if (!Number.isInteger(qty) || qty < 1) {
    throw new Error('qty must be an integer >= 1.');
  }
  if (!Number.isInteger(freeQty) || freeQty < 0) {
    throw new Error('freeQty must be an integer >= 0.');
  }
  if (!Number.isInteger(packSize) || packSize < 1) {
    throw new Error('packSize must be an integer >= 1.');
  }
  const totalUnits = (qty + freeQty) * packSize;
  if (!Number.isSafeInteger(totalUnits)) {
    throw new Error('Total units exceed safe integer range.');
  }
  return totalUnits;
}

export function isNearExpiry(
  expiryIso: string,
  todayIso: string,
  thresholdDays: number = NEAR_EXPIRY_DAYS,
): boolean {
  const expMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(expiryIso);
  const todayMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(todayIso);
  if (!expMatch || !todayMatch) {
    return false;
  }
  const expMs = Date.UTC(
    Number(expMatch[1]),
    Number(expMatch[2]) - 1,
    Number(expMatch[3]),
  );
  const todayMs = Date.UTC(
    Number(todayMatch[1]),
    Number(todayMatch[2]) - 1,
    Number(todayMatch[3]),
  );
  const diffDays = Math.floor((expMs - todayMs) / 86_400_000);
  return diffDays <= thresholdDays;
}

export function hasPriceChangePaise(
  newRupees: number,
  existingRupees: number | null | undefined,
): boolean {
  if (existingRupees === null || existingRupees === undefined) {
    return false;
  }
  return toPaise(newRupees) !== toPaise(existingRupees);
}

export interface NormalizedImportValues {
  itemName: string;
  saltComposition: string;
  manufacturer: string;
  batchNo: string;
  expiryDate: string;
  packSize: number;
  qty: number;
  freeQty: number;
  qtyUnits: number;
  mrp: number;
  ptr: number;
  mrpPaise: number;
  ptrPaise: number;
  gstPercent: number;
  hsnCode: string;
  errors: string[];
}

export function validateAndNormalizeImportInput(input: {
  itemName: unknown;
  saltComposition?: unknown;
  manufacturer?: unknown;
  batchNo: unknown;
  expiryDate: unknown;
  packSize: unknown;
  qty: unknown;
  freeQty?: unknown;
  mrp: unknown;
  ptr?: unknown;
  gstPercent?: unknown;
  hsnCode?: unknown;
}): NormalizedImportValues {
  const errors: string[] = [];

  const itemName = String(input.itemName ?? '').trim();
  if (!itemName) {
    errors.push('Item Name is required.');
  }

  const saltComposition = String(input.saltComposition ?? '').trim();
  const manufacturer = String(input.manufacturer ?? '').trim();

  const batchNo = String(input.batchNo ?? '').trim();
  if (!batchNo) {
    errors.push('Batch No is required.');
  }

  const parsedExpiry = parseExpiryDate(input.expiryDate);
  if (!parsedExpiry) {
    errors.push('Expiry Date is missing or invalid.');
  }

  const packSizeRaw = Number(String(input.packSize ?? '').trim());
  const packSize =
    Number.isFinite(packSizeRaw) && Number.isInteger(packSizeRaw) && packSizeRaw >= 1
      ? packSizeRaw
      : 0;
  if (packSize < 1) {
    errors.push('Pack Size must be a whole number >= 1.');
  }

  const qtyRaw = Number(String(input.qty ?? '').trim());
  const qty =
    Number.isFinite(qtyRaw) && Number.isInteger(qtyRaw) && qtyRaw >= 1
      ? qtyRaw
      : 0;
  if (qty < 1) {
    errors.push('Qty must be a whole number >= 1.');
  }

  const freeRawStr = String(input.freeQty ?? '').trim();
  let freeQty = 0;
  if (freeRawStr !== '') {
    const freeRaw = Number(freeRawStr);
    if (!Number.isFinite(freeRaw) || !Number.isInteger(freeRaw) || freeRaw < 0) {
      errors.push('Free Qty must be a whole number >= 0.');
    } else {
      freeQty = freeRaw;
    }
  }

  const mrpRaw = Number(String(input.mrp ?? '').trim());
  let mrpPaise = 0;
  let mrp = 0;
  if (String(input.mrp ?? '').trim() === '' || !Number.isFinite(mrpRaw) || mrpRaw < 0) {
    errors.push('MRP must be a valid non-negative number.');
  } else {
    mrpPaise = toPaise(mrpRaw);
    mrp = fromPaise(mrpPaise);
  }

  const ptrStr = String(input.ptr ?? '').trim();
  let ptrPaise = 0;
  let ptr = 0;
  if (ptrStr !== '') {
    const ptrRaw = Number(ptrStr);
    if (!Number.isFinite(ptrRaw) || ptrRaw < 0) {
      errors.push('PTR must be a valid non-negative number.');
    } else {
      ptrPaise = toPaise(ptrRaw);
      ptr = fromPaise(ptrPaise);
    }
  }

  const gstStr = String(input.gstPercent ?? '').trim();
  let gstPercent = 12;
  if (gstStr !== '') {
    const gstRaw = Number(gstStr);
    if (!Number.isFinite(gstRaw) || gstRaw < 0 || gstRaw > 100) {
      errors.push('GST % must be between 0 and 100.');
    } else {
      gstPercent = gstRaw;
    }
  }

  const hsnCode = String(input.hsnCode ?? '').trim() || '3004';

  const qtyUnits =
    packSize >= 1 && qty >= 1 && errors.every((e) => !e.includes('Free Qty'))
      ? calculateImportedQtyUnits(qty, freeQty, packSize)
      : 0;

  return {
    itemName,
    saltComposition,
    manufacturer,
    batchNo,
    expiryDate: parsedExpiry ?? String(input.expiryDate ?? '').trim(),
    packSize,
    qty,
    freeQty,
    qtyUnits,
    mrp,
    ptr,
    mrpPaise,
    ptrPaise,
    gstPercent,
    hsnCode,
    errors,
  };
}

const HEADER_SYNONYMS: Record<StockImportFieldKey, readonly string[]> = {
  itemName: ['item name', 'item', 'medicine', 'medicine name', 'product', 'product name', 'name', 'description'],
  saltComposition: ['salt', 'salt composition', 'composition', 'generic', 'generic name'],
  manufacturer: ['company', 'manufacturer', 'mfg', 'mkt', 'brand'],
  batchNo: ['batch', 'batch no', 'batch number', 'lot', 'lot no'],
  expiryDate: ['expiry', 'expiry date', 'exp', 'exp date'],
  packSize: ['pack', 'pack size', 'packing', 'strip size'],
  qty: ['qty', 'quantity', 'strips', 'billed qty'],
  freeQty: ['free', 'free qty', 'bonus', 'sch'],
  mrp: ['mrp', 'rate', 'max retail price'],
  ptr: ['ptr', 'pts', 'purchase rate', 'cost'],
  gstPercent: ['gst', 'gst%', 'gst percent', 'tax', 'tax%'],
  hsnCode: ['hsn', 'hsn code'],
};

export function suggestColumnMapping(headers: string[]): StockImportColumnMapping {
  const mapping: StockImportColumnMapping = {};
  const normalizedHeaders = headers.map((h) => ({
    raw: h,
    norm: h.trim().toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' '),
  }));

  for (const field of STOCK_IMPORT_FIELDS) {
    const synonyms = HEADER_SYNONYMS[field.key];
    const exactMatch = normalizedHeaders.find((h) => synonyms.includes(h.norm));
    if (exactMatch) {
      mapping[field.key] = exactMatch.raw;
    }
  }
  return mapping;
}
