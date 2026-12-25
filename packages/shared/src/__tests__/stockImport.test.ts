import { describe, expect, it } from 'vitest';
import {
  calculateImportedQtyUnits,
  hasPriceChangePaise,
  isNearExpiry,
  parseExpiryDate,
  suggestColumnMapping,
  validateAndNormalizeImportInput,
} from '../stockImport';

describe('stockImport helpers', () => {
  it('converts strips + free qty to individual qty_units', () => {
    expect(calculateImportedQtyUnits(10, 1, 15)).toBe(165);
    expect(calculateImportedQtyUnits(5, 0, 10)).toBe(50);
    expect(() => calculateImportedQtyUnits(0, 0, 10)).toThrow();
    expect(() => calculateImportedQtyUnits(5, -1, 10)).toThrow();
  });

  it('parses YYYY-MM-DD, DD/MM/YYYY, MM/YYYY, and Excel serial dates', () => {
    expect(parseExpiryDate('2027-08-31')).toBe('2027-08-31');
    expect(parseExpiryDate('31/08/2027')).toBe('2027-08-31');
    expect(parseExpiryDate('15-02-2027')).toBe('2027-02-15');
    expect(parseExpiryDate('08/2027')).toBe('2027-08-31');
    expect(parseExpiryDate('02/2028')).toBe('2028-02-29');
    // Excel serial 46630 -> 2027-08-31
    expect(parseExpiryDate(46630)).toBe('2027-08-31');
    expect(parseExpiryDate('46630')).toBe('2027-08-31');
    // Invalid calendar dates
    expect(parseExpiryDate('31/02/2027')).toBeNull();
    expect(parseExpiryDate('13/2027')).toBeNull();
    expect(parseExpiryDate('')).toBeNull();
  });

  it('detects near-expiry within 90 days', () => {
    expect(isNearExpiry('2027-03-20', '2026-12-23')).toBe(true); // 87 days
    expect(isNearExpiry('2027-03-23', '2026-12-23')).toBe(true); // 90 days
    expect(isNearExpiry('2027-03-24', '2026-12-23')).toBe(false); // 91 days
    expect(isNearExpiry('2026-12-01', '2026-12-23')).toBe(true); // already expired
  });

  it('compares MRP and PTR changes using integer paise', () => {
    expect(hasPriceChangePaise(33.6, 33.6)).toBe(false);
    expect(hasPriceChangePaise(35.0, 33.6)).toBe(true);
    expect(hasPriceChangePaise(33.6, null)).toBe(false);
  });

  it('validates required fields and computes paise + units', () => {
    const valid = validateAndNormalizeImportInput({
      itemName: 'Dolo 650',
      saltComposition: 'Paracetamol 650mg',
      manufacturer: 'Micro Labs',
      batchNo: 'DL2602',
      expiryDate: '31/08/2027',
      packSize: '15',
      qty: '10',
      freeQty: '2',
      mrp: '35.50',
      ptr: '25.00',
      gstPercent: '12',
    });
    expect(valid.errors).toEqual([]);
    expect(valid.expiryDate).toBe('2027-08-31');
    expect(valid.qtyUnits).toBe(180);
    expect(valid.mrpPaise).toBe(3550);
    expect(valid.ptrPaise).toBe(2500);

    const invalid = validateAndNormalizeImportInput({
      itemName: '',
      batchNo: '',
      expiryDate: 'invalid',
      packSize: '0',
      qty: '-1',
      mrp: '',
    });
    expect(invalid.errors.length).toBeGreaterThanOrEqual(5);
  });

  it('suggests column mappings from distributor headers', () => {
    const mapping = suggestColumnMapping([
      'Item Name',
      'Salt',
      'Company',
      'Batch',
      'Expiry',
      'Pack',
      'Qty',
      'Free',
      'MRP',
      'PTR',
      'GST',
      'HSN',
    ]);
    expect(mapping).toEqual({
      itemName: 'Item Name',
      saltComposition: 'Salt',
      manufacturer: 'Company',
      batchNo: 'Batch',
      expiryDate: 'Expiry',
      packSize: 'Pack',
      qty: 'Qty',
      freeQty: 'Free',
      mrp: 'MRP',
      ptr: 'PTR',
      gstPercent: 'GST',
      hsnCode: 'HSN',
    });
  });
});
