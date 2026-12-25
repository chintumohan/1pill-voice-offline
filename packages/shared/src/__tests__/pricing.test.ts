import { describe, expect, it } from 'vitest';
import {
  calculateCutStripPricing,
  fromPaise,
  round2,
  toPaise,
} from '../pricing';
import type { UnitType } from '../types';

describe('round2 / toPaise / fromPaise', () => {
  it('rounds numbers to 2 decimal places accurately', () => {
    expect(round2(220)).toBe(220);
    expect(round2(73.3333333)).toBe(73.33);
    expect(round2(73.336)).toBe(73.34);
    expect(round2(-0)).toBe(0);
    expect(round2(-12.345)).toBe(-12.35);
  });

  it('converts between rupees and integer paise without drift', () => {
    expect(toPaise(33.6)).toBe(3360);
    expect(toPaise(220.0)).toBe(22000);
    expect(toPaise(2.24)).toBe(224);
    expect(toPaise(0)).toBe(0);

    expect(fromPaise(3360)).toBe(33.6);
    expect(fromPaise(7333)).toBe(73.33);
    expect(fromPaise(6690)).toBe(66.9);
  });

  it('rejects non-finite numbers', () => {
    expect(() => round2(Number.NaN)).toThrow();
    expect(() => round2(Number.POSITIVE_INFINITY)).toThrow();
    expect(() => toPaise(Number.NaN)).toThrow();
    expect(() => fromPaise(Number.NEGATIVE_INFINITY)).toThrow();
  });
});

describe('calculateCutStripPricing', () => {
  it('prices Pan-D (MRP 220.00, pack 15, GST 12%) for 15 loose tablets at 220.00 exact', () => {
    const res = calculateCutStripPricing({
      qty: 15,
      unitType: 'TABLET',
      packSize: 15,
      stripMrp: 220.0,
      gstPercent: 12,
    });

    expect(res.requestedQty).toBe(15);
    expect(res.qtyUnits).toBe(15);
    expect(res.unitPrice).toBe(14.67);
    expect(res.lineTotal).toBe(220.0);
    expect(res.lineTotalPaise).toBe(22000);
    expect(round2(res.taxableAmount + res.taxAmount)).toBe(220.0);
    expect(res.taxableAmount).toBe(196.43);
    expect(res.taxAmount).toBe(23.57);
  });

  it('prices Pan-D (MRP 220.00, pack 15) for 5 loose tablets at 73.33', () => {
    const res = calculateCutStripPricing({
      qty: 5,
      unitType: 'TABLET',
      packSize: 15,
      stripMrp: 220.0,
      gstPercent: 12,
    });

    expect(res.qtyUnits).toBe(5);
    expect(res.unitPrice).toBe(14.67);
    expect(res.lineTotal).toBe(73.33);
    expect(res.lineTotalPaise).toBe(7333);
    expect(round2(res.taxableAmount + res.taxAmount)).toBe(73.33);
  });

  it('prices Dolo 650 (MRP 33.60, pack 15) for 1 tablet = 2.24 and 2 strips = 67.20', () => {
    const singleTab = calculateCutStripPricing({
      qty: 1,
      unitType: 'TABLET',
      packSize: 15,
      stripMrp: 33.6,
      gstPercent: 12,
    });
    expect(singleTab.qtyUnits).toBe(1);
    expect(singleTab.unitPrice).toBe(2.24);
    expect(singleTab.lineTotal).toBe(2.24);
    expect(singleTab.lineTotalPaise).toBe(224);

    const twoStrips = calculateCutStripPricing({
      qty: 2,
      unitType: 'STRIP',
      packSize: 15,
      stripMrp: 33.6,
      gstPercent: 12,
    });
    expect(twoStrips.requestedQty).toBe(2);
    expect(twoStrips.qtyUnits).toBe(30);
    expect(twoStrips.unitPrice).toBe(33.6);
    expect(twoStrips.lineTotal).toBe(67.2);
    expect(twoStrips.lineTotalPaise).toBe(6720);
    expect(round2(twoStrips.taxableAmount + twoStrips.taxAmount)).toBe(67.2);
  });

  it('prices Augmentin 625 Duo (MRP 223.00, pack 10) for 3 tablets = 66.90 and supports UNIT', () => {
    const res = calculateCutStripPricing({
      qty: 3,
      unitType: 'TABLET',
      packSize: 10,
      stripMrp: 223.0,
      gstPercent: 12,
    });

    expect(res.qtyUnits).toBe(3);
    expect(res.unitPrice).toBe(22.3);
    expect(res.lineTotal).toBe(66.9);
    expect(res.lineTotalPaise).toBe(6690);

    const unitRes = calculateCutStripPricing({
      qty: 3,
      unitType: 'UNIT',
      packSize: 10,
      stripMrp: 223.0,
      gstPercent: 12,
    });
    expect(unitRes).toEqual(res);
  });

  it('handles 0% GST cleanly', () => {
    const res = calculateCutStripPricing({
      qty: 1,
      unitType: 'STRIP',
      packSize: 10,
      stripMrp: 100.0,
      gstPercent: 0,
    });
    expect(res.taxableAmount).toBe(100.0);
    expect(res.taxAmount).toBe(0);
    expect(res.lineTotal).toBe(100.0);
  });

  it('rejects non-integer or <= 0 qty, invalid unitType, packSize < 1, negative MRP/GST', () => {
    expect(() =>
      calculateCutStripPricing({
        qty: 0,
        unitType: 'TABLET',
        packSize: 15,
        stripMrp: 33.6,
        gstPercent: 12,
      }),
    ).toThrow(/qty/i);

    expect(() =>
      calculateCutStripPricing({
        qty: -2,
        unitType: 'STRIP',
        packSize: 15,
        stripMrp: 33.6,
        gstPercent: 12,
      }),
    ).toThrow(/qty/i);

    expect(() =>
      calculateCutStripPricing({
        qty: 1.5,
        unitType: 'TABLET',
        packSize: 15,
        stripMrp: 33.6,
        gstPercent: 12,
      }),
    ).toThrow(/qty/i);

    expect(() =>
      calculateCutStripPricing({
        qty: 1,
        unitType: 'BOX' as UnitType,
        packSize: 15,
        stripMrp: 33.6,
        gstPercent: 12,
      }),
    ).toThrow(/unitType/i);

    expect(() =>
      calculateCutStripPricing({
        qty: 1,
        unitType: 'TABLET',
        packSize: 0,
        stripMrp: 33.6,
        gstPercent: 12,
      }),
    ).toThrow(/packSize/i);

    expect(() =>
      calculateCutStripPricing({
        qty: 1,
        unitType: 'TABLET',
        packSize: 10.5,
        stripMrp: 33.6,
        gstPercent: 12,
      }),
    ).toThrow(/packSize/i);

    expect(() =>
      calculateCutStripPricing({
        qty: 1,
        unitType: 'TABLET',
        packSize: 15,
        stripMrp: -1,
        gstPercent: 12,
      }),
    ).toThrow(/stripMrp/i);

    expect(() =>
      calculateCutStripPricing({
        qty: 1,
        unitType: 'TABLET',
        packSize: 15,
        stripMrp: 33.6,
        gstPercent: -5,
      }),
    ).toThrow(/gstPercent/i);

    expect(() =>
      calculateCutStripPricing({
        qty: 1,
        unitType: 'TABLET',
        packSize: 15,
        stripMrp: 33.6,
        gstPercent: 105,
      }),
    ).toThrow(/gstPercent/i);
  });
});
