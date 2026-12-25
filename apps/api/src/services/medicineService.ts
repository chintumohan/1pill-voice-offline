import type Database from 'better-sqlite3';
import {
  selectFefoBatch,
  type BatchAvailabilityDto,
  type MedicineWithStockDto,
} from '@1pill/shared';
import { localTodayIsoDate } from './date';

interface MedicineRow {
  id: number;
  name: string;
  salt_composition: string;
  manufacturer: string;
  pack_size: number;
  gst_percent: number;
  hsn_code: string;
  unit_label: 'TABLET' | 'CAPSULE' | 'UNIT';
}

interface BatchRow {
  id: number;
  medicine_id: number;
  batch_no: string;
  expiry_date: string;
  mrp: number;
  ptr: number;
  qty_units: number;
  reserved_units: number;
}

function escapeLikePattern(term: string): string {
  return term.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

export function getBatchAvailabilityForMedicine(
  db: Database.Database,
  medicineId: number,
  asOfDate: string,
  excludeBillItemId?: number,
): BatchAvailabilityDto[] {
  const sql = `
    SELECT
      b.id,
      b.medicine_id,
      b.batch_no,
      b.expiry_date,
      b.mrp,
      b.ptr,
      b.qty_units,
      COALESCE(SUM(CASE
        WHEN bl.status IN ('DRAFT', 'HELD')
         AND (? IS NULL OR bi.id != ?)
        THEN bi.qty_units
        ELSE 0
      END), 0) AS reserved_units
    FROM batches b
    LEFT JOIN bill_items bi ON bi.batch_id = b.id
    LEFT JOIN bills bl ON bl.id = bi.bill_id
    WHERE b.medicine_id = ?
    GROUP BY b.id
    ORDER BY b.expiry_date ASC, b.id ASC
  `;

  const rows = db
    .prepare(sql)
    .all(
      excludeBillItemId ?? null,
      excludeBillItemId ?? null,
      medicineId,
    ) as BatchRow[];

  return rows.map((row) => {
    const reservedUnits = Number(row.reserved_units) || 0;
    const availableUnits = Math.max(0, row.qty_units - reservedUnits);
    const isExpired = row.expiry_date < asOfDate;
    return {
      id: row.id,
      medicineId: row.medicine_id,
      batchNo: row.batch_no,
      expiryDate: row.expiry_date,
      mrp: row.mrp,
      ptr: row.ptr,
      qtyUnits: row.qty_units,
      reservedUnits,
      availableUnits,
      isExpired,
    };
  });
}

function hydrateMedicineDto(
  db: Database.Database,
  row: MedicineRow,
  includeExpired: boolean,
  asOfDate: string,
): MedicineWithStockDto {
  const allBatches = getBatchAvailabilityForMedicine(db, row.id, asOfDate);
  const nonExpiredBatches = allBatches.filter((batch) => !batch.isExpired);

  const totalAvailableUnits = nonExpiredBatches.reduce(
    (sum, batch) => sum + batch.availableUnits,
    0,
  );

  const fefoResult = selectFefoBatch(allBatches, 1, asOfDate);
  const fefoBatch = 'batch' in fefoResult ? fefoResult.batch : null;

  return {
    id: row.id,
    name: row.name,
    saltComposition: row.salt_composition,
    manufacturer: row.manufacturer,
    packSize: row.pack_size,
    gstPercent: row.gst_percent,
    hsnCode: row.hsn_code,
    unitLabel: row.unit_label,
    totalAvailableUnits,
    fefoBatch,
    batches: includeExpired ? allBatches : nonExpiredBatches,
  };
}

export function listMedicines(
  db: Database.Database,
  opts: { q?: string; includeExpired?: boolean; asOfDate?: string } = {},
): MedicineWithStockDto[] {
  const asOfDate = opts.asOfDate ?? localTodayIsoDate();
  const includeExpired = opts.includeExpired === true;
  const term = opts.q?.trim() ?? '';

  let rows: MedicineRow[];
  if (term.length === 0) {
    rows = db
      .prepare(
        `SELECT id, name, salt_composition, manufacturer, pack_size, gst_percent, hsn_code, unit_label
         FROM medicines
         WHERE is_active = 1
         ORDER BY name ASC, id ASC`,
      )
      .all() as MedicineRow[];
  } else {
    const pattern = `%${escapeLikePattern(term.toLowerCase())}%`;
    rows = db
      .prepare(
        `SELECT DISTINCT m.id, m.name, m.salt_composition, m.manufacturer, m.pack_size, m.gst_percent, m.hsn_code, m.unit_label
         FROM medicines m
         LEFT JOIN voice_aliases va ON va.medicine_id = m.id
         WHERE m.is_active = 1
           AND (
             LOWER(m.name) LIKE ? ESCAPE '\\'
             OR LOWER(m.salt_composition) LIKE ? ESCAPE '\\'
             OR LOWER(va.alias) LIKE ? ESCAPE '\\'
           )
         ORDER BY m.name ASC, m.id ASC`,
      )
      .all(pattern, pattern, pattern) as MedicineRow[];
  }

  return rows.map((row) =>
    hydrateMedicineDto(db, row, includeExpired, asOfDate),
  );
}

export function getMedicineById(
  db: Database.Database,
  medicineId: number,
  opts: { includeExpired?: boolean; asOfDate?: string } = {},
): MedicineWithStockDto | null {
  const asOfDate = opts.asOfDate ?? localTodayIsoDate();
  const includeExpired = opts.includeExpired === true;

  const row = db
    .prepare(
      `SELECT id, name, salt_composition, manufacturer, pack_size, gst_percent, hsn_code, unit_label
       FROM medicines
       WHERE id = ? AND is_active = 1`,
    )
    .get(medicineId) as MedicineRow | undefined;

  if (!row) {
    return null;
  }

  return hydrateMedicineDto(db, row, includeExpired, asOfDate);
}
