import type Database from 'better-sqlite3';
import {
  calculateCutStripPricing,
  fromPaise,
  round2,
  selectFefoBatch,
  toPaise,
  type BatchAvailabilityDto,
  type BillItemDto,
  type BillStatus,
  type BillWithItemsDto,
  type PaymentMode,
  type UnitType,
} from '@1pill/shared';
import { localTodayIsoDate } from './date';
import { AppError } from './errors';
import { getBatchAvailabilityForMedicine } from './medicineService';

interface BillRow {
  id: number;
  bill_number: string | null;
  status: BillStatus;
  payment_mode: PaymentMode | null;
  customer_id: number | null;
  customer_name: string | null;
  customer_phone: string | null;
  subtotal_amount: number;
  discount_amount: number;
  tax_amount: number;
  total_amount: number;
  notes: string | null;
  created_at: string;
  updated_at: string;
}

interface BillItemJoinedRow {
  id: number;
  bill_id: number;
  medicine_id: number;
  medicine_name: string;
  salt_composition: string;
  manufacturer: string;
  pack_size: number;
  batch_id: number;
  batch_no: string;
  expiry_date: string;
  requested_qty: number;
  qty_units: number;
  unit_type: UnitType;
  unit_label: 'TABLET' | 'CAPSULE' | 'UNIT';
  unit_price: number;
  gst_percent: number;
  line_total: number;
  voice_spoken_text: string | null;
}

interface MedicineLookupRow {
  id: number;
  name: string;
  pack_size: number;
  gst_percent: number;
  unit_label: 'TABLET' | 'CAPSULE' | 'UNIT';
}

interface CustomerRow {
  id: number;
  name: string;
  phone: string | null;
  current_balance: number;
}

const VALID_UNIT_TYPES: ReadonlySet<UnitType> = new Set([
  'STRIP',
  'TABLET',
  'UNIT',
]);

const VALID_PAYMENT_MODES: ReadonlySet<PaymentMode> = new Set([
  'CASH',
  'UPI',
  'CARD',
  'CREDIT',
  'MIXED',
]);

const MAX_MONEY_AMOUNT = 1e12;

function parsePositiveInt(value: unknown, fieldName: string): number {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < 1
  ) {
    throw new AppError(
      400,
      'INVALID_INPUT',
      `${fieldName} must be a safe integer >= 1.`,
    );
  }
  return value;
}

function parseDiscountAmount(value: unknown): number {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value < 0 ||
    value > MAX_MONEY_AMOUNT ||
    !Number.isSafeInteger(Math.round(value * 100))
  ) {
    throw new AppError(
      400,
      'INVALID_INPUT',
      'discountAmount must be a non-negative finite number <= 1000000000000.',
    );
  }
  return round2(value);
}

function parseUnitType(value: unknown): UnitType {
  if (
    typeof value !== 'string' ||
    !VALID_UNIT_TYPES.has(value as UnitType)
  ) {
    throw new AppError(
      400,
      'INVALID_INPUT',
      'unitType must be one of STRIP, TABLET, or UNIT.',
    );
  }
  return value as UnitType;
}

function mapBillItemRow(row: BillItemJoinedRow): BillItemDto {
  return {
    id: row.id,
    billId: row.bill_id,
    medicineId: row.medicine_id,
    medicineName: row.medicine_name,
    saltComposition: row.salt_composition,
    manufacturer: row.manufacturer,
    packSize: row.pack_size,
    batchId: row.batch_id,
    batchNo: row.batch_no,
    expiryDate: row.expiry_date,
    requestedQty: row.requested_qty,
    qtyUnits: row.qty_units,
    unitType: row.unit_type,
    unitLabel: row.unit_label,
    unitPrice: row.unit_price,
    gstPercent: row.gst_percent,
    lineTotal: row.line_total,
    spokenText: row.voice_spoken_text ?? null,
  };
}

function hydrateBill(db: Database.Database, bill: BillRow): BillWithItemsDto {
  const itemRows = db
    .prepare(
      `SELECT
         bi.id,
         bi.bill_id,
         bi.medicine_id,
         m.name AS medicine_name,
         m.salt_composition,
         m.manufacturer,
         bi.pack_size_snapshot AS pack_size,
         bi.batch_id,
         b.batch_no,
         b.expiry_date,
         bi.requested_qty,
         bi.qty_units,
         bi.unit_type,
         m.unit_label,
         bi.unit_price,
         bi.gst_percent,
         bi.line_total,
         bi.voice_spoken_text
       FROM bill_items bi
       JOIN medicines m ON m.id = bi.medicine_id
       JOIN batches b ON b.id = bi.batch_id
       WHERE bi.bill_id = ?
       ORDER BY bi.id ASC`,
    )
    .all(bill.id) as BillItemJoinedRow[];

  return {
    id: bill.id,
    billNumber: bill.bill_number,
    status: bill.status,
    paymentMode: bill.payment_mode,
    customerId: bill.customer_id,
    customerName: bill.customer_name,
    customerPhone: bill.customer_phone,
    subtotalAmount: bill.subtotal_amount,
    discountAmount: bill.discount_amount,
    taxAmount: bill.tax_amount,
    totalAmount: bill.total_amount,
    notes: bill.notes,
    createdAt: bill.created_at,
    updatedAt: bill.updated_at,
    items: itemRows.map(mapBillItemRow),
  };
}

function recalculateBillTotals(db: Database.Database, billId: number): void {
  const bill = db
    .prepare('SELECT id, discount_amount FROM bills WHERE id = ?')
    .get(billId) as { id: number; discount_amount: number } | undefined;

  if (!bill) {
    return;
  }

  const items = db
    .prepare('SELECT line_total, gst_percent FROM bill_items WHERE bill_id = ?')
    .all(billId) as Array<{ line_total: number; gst_percent: number }>;

  let grossPaise = 0;
  let sumTaxPaise = 0;

  for (const item of items) {
    const linePaise = toPaise(item.line_total);
    const taxablePaise = Math.round(
      (linePaise * 100) / (100 + item.gst_percent),
    );
    const lineTaxPaise = linePaise - taxablePaise;
    grossPaise += linePaise;
    sumTaxPaise += lineTaxPaise;
  }

  const requestedDiscountPaise = Math.max(0, toPaise(bill.discount_amount));
  const effectiveDiscountPaise = Math.min(grossPaise, requestedDiscountPaise);
  const totalPaise = grossPaise - effectiveDiscountPaise;

  let taxPaise = 0;
  if (grossPaise > 0 && totalPaise > 0) {
    taxPaise =
      effectiveDiscountPaise === 0
        ? sumTaxPaise
        : Math.round((sumTaxPaise * totalPaise) / grossPaise);
  }
  const subtotalPaise = totalPaise - taxPaise;

  db.prepare(
    `UPDATE bills
     SET subtotal_amount = ?,
         tax_amount = ?,
         total_amount = ?,
         updated_at = (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
     WHERE id = ?`,
  ).run(
    fromPaise(subtotalPaise),
    fromPaise(taxPaise),
    fromPaise(totalPaise),
    billId,
  );
}

function getActiveDraftRow(db: Database.Database): BillRow | undefined {
  return db
    .prepare(
      `SELECT * FROM bills
       WHERE status = 'DRAFT'
       ORDER BY updated_at DESC, id DESC
       LIMIT 1`,
    )
    .get() as BillRow | undefined;
}

export function getDraftBill(db: Database.Database): BillWithItemsDto | null {
  const row = getActiveDraftRow(db);
  return row ? hydrateBill(db, row) : null;
}

export function createOrGetDraftBill(
  db: Database.Database,
  userId: number,
): { draft: BillWithItemsDto; created: boolean } {
  const tx = db.transaction(() => {
    const existing = getActiveDraftRow(db);
    if (existing) {
      return { draft: hydrateBill(db, existing), created: false };
    }

    const result = db
      .prepare(
        `INSERT INTO bills (status, created_by)
         VALUES ('DRAFT', ?)`,
      )
      .run(userId);

    const createdRow = db
      .prepare('SELECT * FROM bills WHERE id = ?')
      .get(Number(result.lastInsertRowid)) as BillRow;

    return { draft: hydrateBill(db, createdRow), created: true };
  });

  return tx();
}

export interface AddDraftItemInput {
  medicineId: unknown;
  qty: unknown;
  unitType: unknown;
  batchId?: unknown;
  allowSplit?: unknown;
  voiceSpokenText?: unknown;
}

export function addItemToDraft(
  db: Database.Database,
  userId: number,
  input: AddDraftItemInput,
  asOfDate: string = localTodayIsoDate(),
): { draft: BillWithItemsDto; addedItems: BillItemDto[] } {
  const medicineId = parsePositiveInt(input.medicineId, 'medicineId');
  const qty = parsePositiveInt(input.qty, 'qty');
  const unitType = parseUnitType(input.unitType);
  const explicitBatchId =
    input.batchId !== undefined && input.batchId !== null
      ? parsePositiveInt(input.batchId, 'batchId')
      : undefined;
  const allowSplit = input.allowSplit === true;
  const voiceSpokenText =
    typeof input.voiceSpokenText === 'string' && input.voiceSpokenText.trim()
      ? input.voiceSpokenText.trim()
      : null;

  const tx = db.transaction(() => {
    const medicine = db
      .prepare(
        `SELECT id, name, pack_size, gst_percent, unit_label
         FROM medicines
         WHERE id = ? AND is_active = 1`,
      )
      .get(medicineId) as MedicineLookupRow | undefined;

    if (!medicine) {
      throw new AppError(
        404,
        'MEDICINE_NOT_FOUND',
        `Medicine ${medicineId} was not found.`,
      );
    }

    const requestedQtyUnits =
      unitType === 'STRIP' ? qty * medicine.pack_size : qty;
    if (!Number.isSafeInteger(requestedQtyUnits)) {
      throw new AppError(
        400,
        'INVALID_INPUT',
        'qty exceeds maximum safe integer units.',
      );
    }

    const batches = getBatchAvailabilityForMedicine(db, medicineId, asOfDate);

    interface AllocationChunk {
      batch: BatchAvailabilityDto;
      requestedQty: number;
      unitType: UnitType;
    }

    const allocations: AllocationChunk[] = [];

    if (explicitBatchId !== undefined) {
      const targetBatch = batches.find((b) => b.id === explicitBatchId);
      if (!targetBatch) {
        throw new AppError(
          404,
          'BATCH_NOT_FOUND',
          `Batch ${explicitBatchId} does not exist for medicine ${medicine.name}.`,
        );
      }
      if (targetBatch.isExpired) {
        throw new AppError(
          409,
          'BATCH_EXPIRED',
          `Batch ${targetBatch.batchNo} expired on ${targetBatch.expiryDate}.`,
          { batchId: targetBatch.id, expiryDate: targetBatch.expiryDate },
        );
      }
      if (targetBatch.availableUnits < requestedQtyUnits) {
        throw new AppError(
          409,
          'INSUFFICIENT_STOCK',
          `Batch ${targetBatch.batchNo} only has ${targetBatch.availableUnits} units available (requested ${requestedQtyUnits}).`,
          {
            batchId: targetBatch.id,
            availableUnits: targetBatch.availableUnits,
            requestedQtyUnits,
          },
        );
      }
      allocations.push({ batch: targetBatch, requestedQty: qty, unitType });
    } else {
      const fefoResult = selectFefoBatch(batches, requestedQtyUnits, asOfDate);
      if ('batch' in fefoResult) {
        allocations.push({
          batch: fefoResult.batch,
          requestedQty: qty,
          unitType,
        });
      } else if (
        fefoResult.errorCode === 'INSUFFICIENT_SINGLE_BATCH_STOCK' &&
        allowSplit
      ) {
        const candidates = batches.filter(
          (b) => !b.isExpired && b.availableUnits > 0,
        );
        let remaining = requestedQtyUnits;
        for (const candidate of candidates) {
          if (remaining <= 0) break;
          const take = Math.min(remaining, candidate.availableUnits);
          if (unitType === 'STRIP' && take % medicine.pack_size === 0) {
            allocations.push({
              batch: candidate,
              requestedQty: take / medicine.pack_size,
              unitType: 'STRIP',
            });
          } else {
            allocations.push({
              batch: candidate,
              requestedQty: take,
              unitType: unitType === 'UNIT' ? 'UNIT' : 'TABLET',
            });
          }
          remaining -= take;
        }
      } else {
        throw new AppError(409, fefoResult.errorCode, fefoResult.message, {
          totalAvailableUnits: fefoResult.totalAvailableUnits,
          requestedQtyUnits,
        });
      }
    }

    let draftRow = getActiveDraftRow(db);
    if (!draftRow) {
      const inserted = db
        .prepare("INSERT INTO bills (status, created_by) VALUES ('DRAFT', ?)")
        .run(userId);
      draftRow = db
        .prepare('SELECT * FROM bills WHERE id = ?')
        .get(Number(inserted.lastInsertRowid)) as BillRow;
    }

    const insertItem = db.prepare(
      `INSERT INTO bill_items (
         bill_id, medicine_id, batch_id, requested_qty, qty_units,
         unit_type, pack_size_snapshot, mrp_snapshot, unit_price,
         gst_percent, line_total, voice_spoken_text
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );

    const addedItemIds: number[] = [];

    for (const chunk of allocations) {
      const pricing = calculateCutStripPricing({
        qty: chunk.requestedQty,
        unitType: chunk.unitType,
        packSize: medicine.pack_size,
        stripMrp: chunk.batch.mrp,
        gstPercent: medicine.gst_percent,
      });

      const res = insertItem.run(
        draftRow.id,
        medicine.id,
        chunk.batch.id,
        pricing.requestedQty,
        pricing.qtyUnits,
        chunk.unitType,
        medicine.pack_size,
        chunk.batch.mrp,
        pricing.unitPrice,
        medicine.gst_percent,
        pricing.lineTotal,
        voiceSpokenText,
      );
      addedItemIds.push(Number(res.lastInsertRowid));
    }

    recalculateBillTotals(db, draftRow.id);

    const updatedDraft = getDraftBill(db);
    if (!updatedDraft) {
      throw new AppError(500, 'INTERNAL_ERROR', 'Failed to reload draft bill.');
    }

    const addedIdSet = new Set(addedItemIds);
    const addedItems = updatedDraft.items.filter((item) =>
      addedIdSet.has(item.id),
    );

    return { draft: updatedDraft, addedItems };
  });

  return tx();
}

export interface UpdateDraftItemInput {
  qty?: unknown;
  unitType?: unknown;
}

export function updateDraftItem(
  db: Database.Database,
  itemId: number,
  input: UpdateDraftItemInput,
  asOfDate: string = localTodayIsoDate(),
): BillWithItemsDto {
  if (input.qty === undefined && input.unitType === undefined) {
    throw new AppError(
      400,
      'INVALID_INPUT',
      'Provide at least one of qty or unitType to update.',
    );
  }

  const tx = db.transaction(() => {
    const existing = db
      .prepare(
        `SELECT bi.id, bi.bill_id, bi.medicine_id, bi.batch_id, bi.requested_qty, bi.unit_type
         FROM bill_items bi
         JOIN bills b ON b.id = bi.bill_id
         WHERE bi.id = ? AND b.status = 'DRAFT'`,
      )
      .get(itemId) as
      | {
          id: number;
          bill_id: number;
          medicine_id: number;
          batch_id: number;
          requested_qty: number;
          unit_type: UnitType;
        }
      | undefined;

    if (!existing) {
      throw new AppError(
        404,
        'BILL_ITEM_NOT_FOUND',
        `Draft bill item ${itemId} was not found.`,
      );
    }

    const medicine = db
      .prepare(
        `SELECT id, name, pack_size, gst_percent, unit_label
         FROM medicines
         WHERE id = ?`,
      )
      .get(existing.medicine_id) as MedicineLookupRow;

    const nextQty =
      input.qty !== undefined
        ? parsePositiveInt(input.qty, 'qty')
        : existing.requested_qty;
    const nextUnitType =
      input.unitType !== undefined
        ? parseUnitType(input.unitType)
        : existing.unit_type;

    const nextQtyUnits =
      nextUnitType === 'STRIP' ? nextQty * medicine.pack_size : nextQty;
    if (!Number.isSafeInteger(nextQtyUnits)) {
      throw new AppError(
        400,
        'INVALID_INPUT',
        'qty exceeds maximum safe integer units.',
      );
    }

    const batches = getBatchAvailabilityForMedicine(
      db,
      existing.medicine_id,
      asOfDate,
      existing.id,
    );

    const fefoResult = selectFefoBatch(batches, nextQtyUnits, asOfDate);
    if (!('batch' in fefoResult)) {
      throw new AppError(409, fefoResult.errorCode, fefoResult.message, {
        totalAvailableUnits: fefoResult.totalAvailableUnits,
        requestedQtyUnits: nextQtyUnits,
      });
    }
    const targetBatch = fefoResult.batch;

    const pricing = calculateCutStripPricing({
      qty: nextQty,
      unitType: nextUnitType,
      packSize: medicine.pack_size,
      stripMrp: targetBatch.mrp,
      gstPercent: medicine.gst_percent,
    });

    db.prepare(
      `UPDATE bill_items
       SET batch_id = ?,
           requested_qty = ?,
           qty_units = ?,
           unit_type = ?,
           pack_size_snapshot = ?,
           mrp_snapshot = ?,
           unit_price = ?,
           gst_percent = ?,
           line_total = ?,
           updated_at = (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
       WHERE id = ?`,
    ).run(
      targetBatch.id,
      pricing.requestedQty,
      pricing.qtyUnits,
      nextUnitType,
      medicine.pack_size,
      targetBatch.mrp,
      pricing.unitPrice,
      medicine.gst_percent,
      pricing.lineTotal,
      existing.id,
    );

    recalculateBillTotals(db, existing.bill_id);

    const updatedDraft = getDraftBill(db);
    if (!updatedDraft) {
      throw new AppError(500, 'INTERNAL_ERROR', 'Failed to reload draft bill.');
    }
    return updatedDraft;
  });

  return tx();
}

export function deleteDraftItem(
  db: Database.Database,
  itemId: number,
): BillWithItemsDto {
  const tx = db.transaction(() => {
    const existing = db
      .prepare(
        `SELECT bi.id, bi.bill_id
         FROM bill_items bi
         JOIN bills b ON b.id = bi.bill_id
         WHERE bi.id = ? AND b.status = 'DRAFT'`,
      )
      .get(itemId) as { id: number; bill_id: number } | undefined;

    if (!existing) {
      throw new AppError(
        404,
        'BILL_ITEM_NOT_FOUND',
        `Draft bill item ${itemId} was not found.`,
      );
    }

    db.prepare('DELETE FROM bill_items WHERE id = ?').run(existing.id);
    recalculateBillTotals(db, existing.bill_id);

    const updatedDraft = getDraftBill(db);
    if (!updatedDraft) {
      throw new AppError(500, 'INTERNAL_ERROR', 'Failed to reload draft bill.');
    }
    return updatedDraft;
  });

  return tx();
}

export interface UpdateDraftMetadataInput {
  discountAmount?: unknown;
  customerName?: unknown;
  customerPhone?: unknown;
  customerId?: unknown;
  notes?: unknown;
}

export function updateDraftMetadata(
  db: Database.Database,
  input: UpdateDraftMetadataInput,
): BillWithItemsDto {
  const tx = db.transaction(() => {
    const draft = getActiveDraftRow(db);
    if (!draft) {
      throw new AppError(
        404,
        'DRAFT_NOT_FOUND',
        'No active draft bill exists.',
      );
    }

    let nextDiscount = draft.discount_amount;
    if (input.discountAmount !== undefined) {
      nextDiscount = parseDiscountAmount(input.discountAmount);
    }

    let nextCustomerId = draft.customer_id;
    let nextCustomerName = draft.customer_name;
    let nextCustomerPhone = draft.customer_phone;

    if (input.customerId !== undefined) {
      if (input.customerId === null) {
        nextCustomerId = null;
      } else {
        const custId = parsePositiveInt(input.customerId, 'customerId');
        const customer = db
          .prepare('SELECT id, name, phone FROM customers_khata WHERE id = ?')
          .get(custId) as CustomerRow | undefined;
        if (!customer) {
          throw new AppError(
            404,
            'CUSTOMER_NOT_FOUND',
            `Customer ${custId} was not found.`,
          );
        }
        nextCustomerId = customer.id;
        if (input.customerName === undefined) {
          nextCustomerName = customer.name;
        }
        if (input.customerPhone === undefined) {
          nextCustomerPhone = customer.phone;
        }
      }
    }

    if (input.customerName !== undefined) {
      if (input.customerName !== null && typeof input.customerName !== 'string') {
        throw new AppError(
          400,
          'INVALID_INPUT',
          'customerName must be a string or null.',
        );
      }
      nextCustomerName = input.customerName;
    }

    if (input.customerPhone !== undefined) {
      if (
        input.customerPhone !== null &&
        typeof input.customerPhone !== 'string'
      ) {
        throw new AppError(
          400,
          'INVALID_INPUT',
          'customerPhone must be a string or null.',
        );
      }
      nextCustomerPhone = input.customerPhone;
    }

    let nextNotes = draft.notes;
    if (input.notes !== undefined) {
      if (input.notes !== null && typeof input.notes !== 'string') {
        throw new AppError(
          400,
          'INVALID_INPUT',
          'notes must be a string or null.',
        );
      }
      nextNotes = input.notes;
    }

    db.prepare(
      `UPDATE bills
       SET discount_amount = ?,
           customer_id = ?,
           customer_name = ?,
           customer_phone = ?,
           notes = ?,
           updated_at = (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
       WHERE id = ?`,
    ).run(
      nextDiscount,
      nextCustomerId,
      nextCustomerName,
      nextCustomerPhone,
      nextNotes,
      draft.id,
    );

    recalculateBillTotals(db, draft.id);

    const updatedDraft = getDraftBill(db);
    if (!updatedDraft) {
      throw new AppError(500, 'INTERNAL_ERROR', 'Failed to reload draft bill.');
    }
    return updatedDraft;
  });

  return tx();
}

export function deleteDraft(db: Database.Database): void {
  const tx = db.transaction(() => {
    db.prepare("DELETE FROM bills WHERE status = 'DRAFT'").run();
  });
  tx();
}

export function holdDraft(db: Database.Database): BillWithItemsDto {
  const tx = db.transaction(() => {
    const draft = getActiveDraftRow(db);
    if (!draft) {
      throw new AppError(
        404,
        'DRAFT_NOT_FOUND',
        'No active draft bill exists.',
      );
    }

    const itemCount = db
      .prepare('SELECT COUNT(*) AS cnt FROM bill_items WHERE bill_id = ?')
      .get(draft.id) as { cnt: number };

    if (itemCount.cnt < 1) {
      throw new AppError(
        400,
        'EMPTY_BILL',
        'Cannot hold an empty draft bill.',
      );
    }

    db.prepare(
      `UPDATE bills
       SET status = 'HELD',
           updated_at = (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
       WHERE id = ?`,
    ).run(draft.id);

    const held = getBillById(db, draft.id);
    if (!held) {
      throw new AppError(500, 'INTERNAL_ERROR', 'Failed to reload held bill.');
    }
    return held;
  });

  return tx();
}

export interface FinalizeDraftInput {
  status: unknown;
  paymentMode?: unknown;
  customerId?: unknown;
  discountAmount?: unknown;
}

function generateNextBillNumber(
  db: Database.Database,
  asOfDate: string,
): string {
  const prefixRow = db
    .prepare("SELECT value FROM settings WHERE key = 'bill_prefix'")
    .get() as { value: string } | undefined;
  const prefix = (prefixRow?.value || 'INV').trim() || 'INV';
  const datePart = asOfDate.replace(/-/g, '');
  const base = `${prefix}-${datePart}-`;

  const row = db
    .prepare('SELECT COUNT(*) AS cnt FROM bills WHERE bill_number LIKE ?')
    .get(`${base}%`) as { cnt: number };

  let seq = (row?.cnt ?? 0) + 1;
  while (true) {
    const candidate = `${base}${String(seq).padStart(4, '0')}`;
    const exists = db
      .prepare('SELECT 1 FROM bills WHERE bill_number = ?')
      .get(candidate);
    if (!exists) {
      return candidate;
    }
    seq += 1;
  }
}

export function finalizeDraft(
  db: Database.Database,
  userId: number,
  input: FinalizeDraftInput,
  asOfDate: string = localTodayIsoDate(),
): BillWithItemsDto {
  if (input.status !== 'PAID' && input.status !== 'UDHAAR') {
    throw new AppError(
      400,
      'INVALID_INPUT',
      "Finalize status must be 'PAID' or 'UDHAAR'.",
    );
  }
  const targetStatus: 'PAID' | 'UDHAAR' = input.status;

  let paymentMode: PaymentMode;
  if (input.paymentMode === undefined || input.paymentMode === null) {
    paymentMode = targetStatus === 'UDHAAR' ? 'CREDIT' : 'CASH';
  } else if (
    typeof input.paymentMode === 'string' &&
    VALID_PAYMENT_MODES.has(input.paymentMode as PaymentMode)
  ) {
    paymentMode = input.paymentMode as PaymentMode;
  } else {
    throw new AppError(
      400,
      'INVALID_INPUT',
      'paymentMode must be CASH, UPI, CARD, CREDIT, or MIXED.',
    );
  }

  const tx = db.transaction(() => {
    const draft = getActiveDraftRow(db);
    if (!draft) {
      throw new AppError(
        404,
        'DRAFT_NOT_FOUND',
        'No active draft bill exists.',
      );
    }

    const items = db
      .prepare(
        `SELECT id, batch_id, qty_units
         FROM bill_items
         WHERE bill_id = ?`,
      )
      .all(draft.id) as Array<{
      id: number;
      batch_id: number;
      qty_units: number;
    }>;

    if (items.length === 0) {
      throw new AppError(
        400,
        'EMPTY_BILL',
        'Cannot finalize an empty draft bill.',
      );
    }

    if (input.discountAmount !== undefined) {
      const parsedDiscount = parseDiscountAmount(input.discountAmount);
      db.prepare('UPDATE bills SET discount_amount = ? WHERE id = ?').run(
        parsedDiscount,
        draft.id,
      );
    }

    recalculateBillTotals(db, draft.id);
    const recalculated = db
      .prepare('SELECT * FROM bills WHERE id = ?')
      .get(draft.id) as BillRow;

    let resolvedCustomerId = recalculated.customer_id;
    let resolvedCustomerName = recalculated.customer_name;
    let resolvedCustomerPhone = recalculated.customer_phone;

    if (input.customerId !== undefined && input.customerId !== null) {
      resolvedCustomerId = parsePositiveInt(input.customerId, 'customerId');
    }

    let customer: CustomerRow | undefined;
    if (resolvedCustomerId !== null) {
      customer = db
        .prepare(
          'SELECT id, name, phone, current_balance FROM customers_khata WHERE id = ?',
        )
        .get(resolvedCustomerId) as CustomerRow | undefined;
      if (!customer) {
        throw new AppError(
          404,
          'CUSTOMER_NOT_FOUND',
          `Customer ${resolvedCustomerId} was not found.`,
        );
      }
      resolvedCustomerName = customer.name;
      resolvedCustomerPhone = customer.phone;
    }

    if (targetStatus === 'UDHAAR' && !customer) {
      throw new AppError(
        400,
        'CUSTOMER_REQUIRED',
        'customerId is required when finalizing a bill as UDHAAR.',
      );
    }

    // Aggregate requested qty per batch
    const neededByBatch = new Map<number, number>();
    for (const item of items) {
      neededByBatch.set(
        item.batch_id,
        (neededByBatch.get(item.batch_id) ?? 0) + item.qty_units,
      );
    }

    for (const [batchId, neededQty] of neededByBatch.entries()) {
      const batch = db
        .prepare(
          `SELECT
             b.id,
             b.batch_no,
             b.expiry_date,
             b.qty_units,
             COALESCE(SUM(CASE WHEN bl.status = 'HELD' THEN bi.qty_units ELSE 0 END), 0) AS held_units
           FROM batches b
           LEFT JOIN bill_items bi ON bi.batch_id = b.id
           LEFT JOIN bills bl ON bl.id = bi.bill_id
           WHERE b.id = ?
           GROUP BY b.id`,
        )
        .get(batchId) as
        | {
            id: number;
            batch_no: string;
            expiry_date: string;
            qty_units: number;
            held_units: number;
          }
        | undefined;

      if (!batch) {
        throw new AppError(
          409,
          'BATCH_NOT_FOUND',
          `Batch ${batchId} is no longer available.`,
        );
      }
      if (batch.expiry_date < asOfDate) {
        throw new AppError(
          409,
          'BATCH_EXPIRED',
          `Batch ${batch.batch_no} expired on ${batch.expiry_date}.`,
        );
      }
      const unheldUnits = batch.qty_units - Number(batch.held_units || 0);
      if (unheldUnits < neededQty) {
        throw new AppError(
          409,
          'INSUFFICIENT_STOCK',
          `Batch ${batch.batch_no} has insufficient stock (${unheldUnits} available, ${neededQty} needed).`,
        );
      }

      const deductResult = db
        .prepare(
          `UPDATE batches
           SET qty_units = qty_units - ?,
               updated_at = (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
           WHERE id = ? AND qty_units >= ?`,
        )
        .run(neededQty, batchId, neededQty);

      if (deductResult.changes !== 1) {
        throw new AppError(
          409,
          'INSUFFICIENT_STOCK',
          `Concurrent stock deduction failed for batch ${batch.batch_no}.`,
        );
      }
    }

    const billNumber = generateNextBillNumber(db, asOfDate);

    db.prepare(
      `UPDATE bills
       SET bill_number = ?,
           status = ?,
           payment_mode = ?,
           customer_id = ?,
           customer_name = ?,
           customer_phone = ?,
           updated_at = (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
       WHERE id = ?`,
    ).run(
      billNumber,
      targetStatus,
      paymentMode,
      resolvedCustomerId,
      resolvedCustomerName,
      resolvedCustomerPhone,
      draft.id,
    );

    if (targetStatus === 'UDHAAR' && customer && recalculated.total_amount > 0) {
      const newBalance = round2(
        customer.current_balance + recalculated.total_amount,
      );
      db.prepare(
        `INSERT INTO khata_ledger (
           customer_id, bill_id, entry_type, amount, balance_after, note, created_by
         ) VALUES (?, ?, 'DEBIT', ?, ?, ?, ?)`,
      ).run(
        customer.id,
        draft.id,
        recalculated.total_amount,
        newBalance,
        `Udhaar bill ${billNumber}`,
        userId,
      );
      db.prepare(
        `UPDATE customers_khata
         SET current_balance = ?,
             updated_at = (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
         WHERE id = ?`,
      ).run(newBalance, customer.id);
    }

    const finalized = getBillById(db, draft.id);
    if (!finalized) {
      throw new AppError(
        500,
        'INTERNAL_ERROR',
        'Failed to reload finalized bill.',
      );
    }
    return finalized;
  });

  return tx();
}

export function listBills(
  db: Database.Database,
  opts: { status?: string; limit?: number } = {},
): BillWithItemsDto[] {
  const limit = Math.min(200, Math.max(1, opts.limit ?? 50));
  const status = opts.status?.trim();

  let rows: BillRow[];
  if (status) {
    if (
      status !== 'DRAFT' &&
      status !== 'HELD' &&
      status !== 'PAID' &&
      status !== 'UDHAAR'
    ) {
      throw new AppError(
        400,
        'INVALID_INPUT',
        'status filter must be DRAFT, HELD, PAID, or UDHAAR.',
      );
    }
    rows = db
      .prepare(
        `SELECT * FROM bills
         WHERE status = ?
         ORDER BY updated_at DESC, id DESC
         LIMIT ?`,
      )
      .all(status, limit) as BillRow[];
  } else {
    rows = db
      .prepare(
        `SELECT * FROM bills
         ORDER BY updated_at DESC, id DESC
         LIMIT ?`,
      )
      .all(limit) as BillRow[];
  }

  return rows.map((row) => hydrateBill(db, row));
}

export function getBillById(
  db: Database.Database,
  billId: number,
): BillWithItemsDto | null {
  const row = db
    .prepare('SELECT * FROM bills WHERE id = ?')
    .get(billId) as BillRow | undefined;

  return row ? hydrateBill(db, row) : null;
}

export function resumeHeldBill(
  db: Database.Database,
  billId: number,
): BillWithItemsDto {
  const tx = db.transaction(() => {
    const target = db
      .prepare('SELECT * FROM bills WHERE id = ?')
      .get(billId) as BillRow | undefined;

    if (!target) {
      throw new AppError(404, 'BILL_NOT_FOUND', `Bill ${billId} was not found.`);
    }

    if (target.status !== 'HELD') {
      throw new AppError(
        409,
        'BILL_NOT_HELD',
        `Bill ${billId} has status ${target.status}; only HELD bills can be resumed.`,
      );
    }

    const activeDraft = getActiveDraftRow(db);
    if (activeDraft) {
      const countRow = db
        .prepare('SELECT COUNT(*) AS cnt FROM bill_items WHERE bill_id = ?')
        .get(activeDraft.id) as { cnt: number };

      if (countRow.cnt > 0) {
        throw new AppError(
          409,
          'ACTIVE_DRAFT_EXISTS',
          'Cannot resume a held bill while a non-empty draft bill is active.',
          { activeDraftId: activeDraft.id },
        );
      }

      db.prepare('DELETE FROM bills WHERE id = ?').run(activeDraft.id);
    }

    db.prepare(
      `UPDATE bills
       SET status = 'DRAFT',
           updated_at = (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
       WHERE id = ?`,
    ).run(billId);

    const resumed = getDraftBill(db);
    if (!resumed) {
      throw new AppError(
        500,
        'INTERNAL_ERROR',
        'Failed to reload resumed draft bill.',
      );
    }
    return resumed;
  });

  return tx();
}
