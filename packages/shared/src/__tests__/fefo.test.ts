import { describe, expect, it } from 'vitest';
import { selectFefoBatch } from '../fefo';
import type { BatchAvailabilityDto } from '../types';

function makeBatch(
  overrides: Partial<BatchAvailabilityDto> & { id: number; batchNo: string; expiryDate: string },
): BatchAvailabilityDto {
  const qtyUnits = overrides.qtyUnits ?? 30;
  const reservedUnits = overrides.reservedUnits ?? 0;
  return {
    medicineId: 1,
    mrp: 33.6,
    ptr: 24.0,
    qtyUnits,
    reservedUnits,
    availableUnits: overrides.availableUnits ?? qtyUnits - reservedUnits,
    isExpired: overrides.isExpired ?? false,
    ...overrides,
  };
}

describe('selectFefoBatch', () => {
  const asOf = '2026-12-23';

  it('excludes expired batches and selects the earliest non-expired batch with sufficient stock', () => {
    const batches: BatchAvailabilityDto[] = [
      makeBatch({
        id: 1,
        batchNo: 'DL2509',
        expiryDate: '2025-09-30',
        availableUnits: 30,
        isExpired: true,
      }),
      makeBatch({
        id: 3,
        batchNo: 'DL2601',
        expiryDate: '2027-08-31',
        availableUnits: 165,
      }),
      makeBatch({
        id: 2,
        batchNo: 'DL2600',
        expiryDate: '2027-03-31',
        availableUnits: 45,
      }),
    ];

    const result = selectFefoBatch(batches, 15, asOf);
    expect('batch' in result).toBe(true);
    if ('batch' in result) {
      expect(result.batch.id).toBe(2);
      expect(result.batch.batchNo).toBe('DL2600');
    }
  });

  it('treats expiryDate equal to asOfDateIso as non-expired', () => {
    const batches: BatchAvailabilityDto[] = [
      makeBatch({ id: 10, batchNo: 'TODAY', expiryDate: asOf, availableUnits: 10 }),
      makeBatch({ id: 11, batchNo: 'LATER', expiryDate: '2027-01-01', availableUnits: 20 }),
    ];

    const result = selectFefoBatch(batches, 5, asOf);
    expect('batch' in result).toBe(true);
    if ('batch' in result) {
      expect(result.batch.id).toBe(10);
    }
  });

  it('skips an earlier non-expired batch with insufficient available units and picks a later batch', () => {
    const batches: BatchAvailabilityDto[] = [
      makeBatch({ id: 1, batchNo: 'DL2509', expiryDate: '2025-09-30', availableUnits: 100 }),
      makeBatch({ id: 2, batchNo: 'DL2600', expiryDate: '2027-03-31', availableUnits: 45 }),
      makeBatch({ id: 3, batchNo: 'DL2601', expiryDate: '2027-08-31', availableUnits: 165 }),
    ];

    const result = selectFefoBatch(batches, 60, asOf);
    expect('batch' in result).toBe(true);
    if ('batch' in result) {
      expect(result.batch.id).toBe(3);
      expect(result.batch.batchNo).toBe('DL2601');
    }
  });

  it('breaks ties on identical expiryDate by lowest id ASC', () => {
    const batches: BatchAvailabilityDto[] = [
      makeBatch({ id: 25, batchNo: 'B25', expiryDate: '2027-06-30', availableUnits: 30 }),
      makeBatch({ id: 12, batchNo: 'B12', expiryDate: '2027-06-30', availableUnits: 30 }),
      makeBatch({ id: 19, batchNo: 'B19', expiryDate: '2027-06-30', availableUnits: 30 }),
    ];

    const result = selectFefoBatch(batches, 10, asOf);
    expect('batch' in result).toBe(true);
    if ('batch' in result) {
      expect(result.batch.id).toBe(12);
      expect(result.batch.batchNo).toBe('B12');
    }
  });

  it('returns NO_VALID_BATCH when no batches exist, all are expired, or all valid batches have 0 availableUnits', () => {
    expect(selectFefoBatch([], 1, asOf)).toMatchObject({
      errorCode: 'NO_VALID_BATCH',
      totalAvailableUnits: 0,
    });

    const onlyExpired = [
      makeBatch({ id: 1, batchNo: 'EXP1', expiryDate: '2026-12-22', availableUnits: 50 }),
    ];
    expect(selectFefoBatch(onlyExpired, 5, asOf)).toMatchObject({
      errorCode: 'NO_VALID_BATCH',
      totalAvailableUnits: 0,
    });

    const zeroAvailable = [
      makeBatch({ id: 2, batchNo: 'ZERO', expiryDate: '2027-05-01', availableUnits: 0 }),
    ];
    expect(selectFefoBatch(zeroAvailable, 1, asOf)).toMatchObject({
      errorCode: 'NO_VALID_BATCH',
      totalAvailableUnits: 0,
    });
  });

  it('returns INSUFFICIENT_STOCK when total valid stock is positive but less than requested', () => {
    const batches: BatchAvailabilityDto[] = [
      makeBatch({ id: 1, batchNo: 'EXP', expiryDate: '2025-01-01', availableUnits: 100 }),
      makeBatch({ id: 2, batchNo: 'B1', expiryDate: '2027-03-31', availableUnits: 10 }),
      makeBatch({ id: 3, batchNo: 'B2', expiryDate: '2027-08-31', availableUnits: 15 }),
    ];

    const result = selectFefoBatch(batches, 30, asOf);
    expect(result).toMatchObject({
      errorCode: 'INSUFFICIENT_STOCK',
      totalAvailableUnits: 25,
    });
  });

  it('returns INSUFFICIENT_SINGLE_BATCH_STOCK when combined valid stock suffices but no single batch has enough', () => {
    const batches: BatchAvailabilityDto[] = [
      makeBatch({ id: 1, batchNo: 'B1', expiryDate: '2027-03-31', availableUnits: 20 }),
      makeBatch({ id: 2, batchNo: 'B2', expiryDate: '2027-08-31', availableUnits: 25 }),
    ];

    const result = selectFefoBatch(batches, 30, asOf);
    expect(result).toMatchObject({
      errorCode: 'INSUFFICIENT_SINGLE_BATCH_STOCK',
      totalAvailableUnits: 45,
    });
  });

  it('rejects invalid requestedQtyUnits or invalid asOfDateIso', () => {
    expect(() => selectFefoBatch([], 0, asOf)).toThrow(/requestedQtyUnits/i);
    expect(() => selectFefoBatch([], 1.5, asOf)).toThrow(/requestedQtyUnits/i);
    expect(() => selectFefoBatch([], 1, '2026/12/23')).toThrow(/asOfDateIso/i);
  });
});
