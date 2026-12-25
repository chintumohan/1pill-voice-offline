import type { BatchAvailabilityDto } from './types';

export type FefoErrorCode =
  | 'NO_VALID_BATCH'
  | 'INSUFFICIENT_STOCK'
  | 'INSUFFICIENT_SINGLE_BATCH_STOCK';

export type FefoSelectionResult =
  | { batch: BatchAvailabilityDto }
  | {
      errorCode: FefoErrorCode;
      totalAvailableUnits: number;
      message: string;
    };

export function selectFefoBatch(
  batches: BatchAvailabilityDto[],
  requestedQtyUnits: number,
  asOfDateIso: string,
): FefoSelectionResult {
  if (
    typeof requestedQtyUnits !== 'number' ||
    !Number.isSafeInteger(requestedQtyUnits) ||
    requestedQtyUnits < 1
  ) {
    throw new Error('requestedQtyUnits must be a positive safe integer >= 1.');
  }

  if (typeof asOfDateIso !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(asOfDateIso)) {
    throw new Error('asOfDateIso must be a YYYY-MM-DD date string.');
  }

  const nonExpiredSorted = batches
    .filter((batch) => batch.expiryDate >= asOfDateIso)
    .sort((a, b) => {
      if (a.expiryDate !== b.expiryDate) {
        return a.expiryDate < b.expiryDate ? -1 : 1;
      }
      return a.id - b.id;
    });

  const totalAvailableUnits = nonExpiredSorted.reduce(
    (sum, batch) => sum + Math.max(0, batch.availableUnits),
    0,
  );

  const selected = nonExpiredSorted.find(
    (batch) => batch.availableUnits >= requestedQtyUnits,
  );

  if (selected) {
    return { batch: selected };
  }

  if (totalAvailableUnits === 0) {
    return {
      errorCode: 'NO_VALID_BATCH',
      totalAvailableUnits: 0,
      message: 'No non-expired batch with available stock was found.',
    };
  }

  if (totalAvailableUnits < requestedQtyUnits) {
    return {
      errorCode: 'INSUFFICIENT_STOCK',
      totalAvailableUnits,
      message: `Insufficient stock: requested ${requestedQtyUnits} units, only ${totalAvailableUnits} units available.`,
    };
  }

  return {
    errorCode: 'INSUFFICIENT_SINGLE_BATCH_STOCK',
    totalAvailableUnits,
    message: `No single batch has ${requestedQtyUnits} units available (total available across batches: ${totalAvailableUnits}).`,
  };
}
