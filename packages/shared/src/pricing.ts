import type { UnitType } from './types';

export interface CutStripPricingInput {
  qty: number;
  unitType: UnitType;
  packSize: number;
  stripMrp: number;
  gstPercent: number;
}

export interface CutStripPricingResult {
  requestedQty: number;
  qtyUnits: number;
  unitPrice: number;
  lineTotal: number;
  lineTotalPaise: number;
  taxableAmount: number;
  taxAmount: number;
}

const VALID_UNIT_TYPES: ReadonlySet<UnitType> = new Set([
  'STRIP',
  'TABLET',
  'UNIT',
]);

export function round2(value: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error('Value must be a finite number.');
  }
  const sign = value < 0 ? -1 : 1;
  const abs = Math.abs(value);
  const scaled = abs * 100;
  if (!Number.isFinite(scaled)) {
    throw new Error('Value exceeds finite rounding range.');
  }
  const nudge = Math.max(Number.EPSILON, scaled * Number.EPSILON * 2);
  const rounded = Math.round(scaled + nudge) / 100;
  return rounded === 0 ? 0 : sign * rounded;
}

export function toPaise(rupees: number): number {
  if (typeof rupees !== 'number' || !Number.isFinite(rupees)) {
    throw new Error('Rupee amount must be a finite number.');
  }
  const sign = rupees < 0 ? -1 : 1;
  const abs = Math.abs(rupees);
  const scaled = abs * 100;
  if (!Number.isFinite(scaled)) {
    throw new Error('Rupee amount exceeds finite paise range.');
  }
  const nudge = Math.max(Number.EPSILON, scaled * Number.EPSILON * 2);
  const paise = Math.round(scaled + nudge);
  if (!Number.isSafeInteger(paise)) {
    throw new Error('Paise amount exceeds safe integer range.');
  }
  return paise === 0 ? 0 : sign * paise;
}

export function fromPaise(paise: number): number {
  if (typeof paise !== 'number' || !Number.isFinite(paise)) {
    throw new Error('Paise amount must be a finite number.');
  }
  return round2(paise / 100);
}

export function calculateCutStripPricing(
  input: CutStripPricingInput,
): CutStripPricingResult {
  if (
    typeof input.qty !== 'number' ||
    !Number.isSafeInteger(input.qty) ||
    input.qty < 1
  ) {
    throw new Error('qty must be a positive safe integer >= 1.');
  }

  if (!VALID_UNIT_TYPES.has(input.unitType)) {
    throw new Error('unitType must be STRIP, TABLET, or UNIT.');
  }

  if (
    typeof input.packSize !== 'number' ||
    !Number.isSafeInteger(input.packSize) ||
    input.packSize < 1
  ) {
    throw new Error('packSize must be a positive safe integer >= 1.');
  }

  if (
    typeof input.stripMrp !== 'number' ||
    !Number.isFinite(input.stripMrp) ||
    input.stripMrp < 0
  ) {
    throw new Error('stripMrp must be a non-negative finite number.');
  }

  if (
    typeof input.gstPercent !== 'number' ||
    !Number.isFinite(input.gstPercent) ||
    input.gstPercent < 0 ||
    input.gstPercent > 100
  ) {
    throw new Error('gstPercent must be a finite number between 0 and 100.');
  }

  const qtyUnits =
    input.unitType === 'STRIP' ? input.qty * input.packSize : input.qty;

  if (!Number.isSafeInteger(qtyUnits)) {
    throw new Error('qty exceeds safe integer unit count.');
  }

  const stripMrpPaise = toPaise(input.stripMrp);
  const lineTotalPaise = Math.round(
    (qtyUnits * stripMrpPaise) / input.packSize,
  );
  const lineTotal = fromPaise(lineTotalPaise);

  const unitPrice =
    input.unitType === 'STRIP'
      ? round2(input.stripMrp)
      : round2(input.stripMrp / input.packSize);

  const taxablePaise = Math.round(
    (lineTotalPaise * 100) / (100 + input.gstPercent),
  );
  const taxPaise = lineTotalPaise - taxablePaise;

  return {
    requestedQty: input.qty,
    qtyUnits,
    unitPrice,
    lineTotal,
    lineTotalPaise,
    taxableAmount: fromPaise(taxablePaise),
    taxAmount: fromPaise(taxPaise),
  };
}
