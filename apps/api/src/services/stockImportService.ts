import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import * as XLSX from 'xlsx';
import {
  DEFAULT_VOICE_DOSAGE_TERMS,
  fromPaise,
  hasPriceChangePaise,
  isNearExpiry,
  suggestColumnMapping,
  validateAndNormalizeImportInput,
  type DistributorTemplateDto,
  type StockImportColumnMapping,
  type StockImportConfirmItem,
  type StockImportConfirmResponse,
  type StockImportPreviewRow,
} from '@1pill/shared';
import { AppError } from './errors';

interface TemplateRow {
  id: number;
  distributor_name: string;
  file_format: 'CSV' | 'XLSX' | 'TSV';
  column_mapping_json: string;
  date_format: string;
  has_header: number;
  created_at: string;
  updated_at: string;
}

interface MedicineRow {
  id: number;
  name: string;
  salt_composition: string;
  manufacturer: string;
  pack_size: number;
}

interface LatestBatchRow {
  mrp: number;
  ptr: number;
}

export interface ParsedSpreadsheetResult {
  fileName: string;
  fileFormat: 'CSV' | 'XLSX' | 'TSV';
  headers: string[];
  rawRows: Record<string, string>[];
}

function detectFileFormat(fileName: string): 'CSV' | 'XLSX' | 'TSV' {
  const ext = path.extname(fileName).toLowerCase();
  if (ext === '.csv') return 'CSV';
  if (ext === '.tsv') return 'TSV';
  return 'XLSX';
}

function cellToString(val: unknown): string {
  if (val === null || val === undefined) {
    return '';
  }
  if (val instanceof Date) {
    const y = val.getUTCFullYear();
    const m = String(val.getUTCMonth() + 1).padStart(2, '0');
    const d = String(val.getUTCDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  return String(val).trim();
}

export function parseSpreadsheetBuffer(
  buffer: Buffer,
  fileName: string,
): ParsedSpreadsheetResult {
  if (!buffer || buffer.length === 0) {
    throw new AppError(400, 'EMPTY_FILE', 'Uploaded spreadsheet file is empty.');
  }

  let workbook: XLSX.WorkBook;
  try {
    workbook = XLSX.read(buffer, { type: 'buffer', raw: true });
  } catch (err) {
    throw new AppError(
      400,
      'INVALID_SPREADSHEET',
      err instanceof Error ? err.message : 'Unable to parse spreadsheet file.',
    );
  }

  const firstSheetName = workbook.SheetNames[0];
  if (!firstSheetName) {
    throw new AppError(400, 'EMPTY_WORKBOOK', 'Spreadsheet contains no sheets.');
  }

  const sheet = workbook.Sheets[firstSheetName];
  const matrix = XLSX.utils.sheet_to_json<unknown[]>(sheet, {
    header: 1,
    raw: true,
    defval: '',
  });

  if (matrix.length === 0) {
    throw new AppError(400, 'EMPTY_SHEET', 'Spreadsheet has no rows.');
  }

  const rawHeaders = (matrix[0] ?? []).map((cell) => cellToString(cell));
  const headers = rawHeaders.filter((h) => h.length > 0);
  if (headers.length === 0) {
    throw new AppError(
      400,
      'MISSING_HEADERS',
      'First row must contain column headers.',
    );
  }

  const rawRows: Record<string, string>[] = [];
  for (let i = 1; i < matrix.length; i++) {
    const rowArr = matrix[i] ?? [];
    const record: Record<string, string> = {};
    let hasAnyValue = false;
    for (let colIdx = 0; colIdx < rawHeaders.length; colIdx++) {
      const header = rawHeaders[colIdx];
      if (!header) continue;
      const value = cellToString(rowArr[colIdx]);
      record[header] = value;
      if (value.length > 0) {
        hasAnyValue = true;
      }
    }
    if (hasAnyValue) {
      rawRows.push(record);
    }
  }

  if (rawRows.length === 0) {
    throw new AppError(400, 'NO_DATA_ROWS', 'Spreadsheet has no data rows.');
  }

  return {
    fileName,
    fileFormat: detectFileFormat(fileName),
    headers,
    rawRows,
  };
}

function mapTemplateRow(row: TemplateRow): DistributorTemplateDto {
  let columnMapping: StockImportColumnMapping = {};
  try {
    const raw = JSON.parse(row.column_mapping_json) as Record<string, string>;
    columnMapping = {
      ...raw,
      ...(raw.name && !raw.itemName ? { itemName: raw.name } : {}),
      ...(raw.free && !raw.freeQty ? { freeQty: raw.free } : {}),
    };
    delete (columnMapping as Record<string, unknown>).name;
    delete (columnMapping as Record<string, unknown>).free;
  } catch {
    columnMapping = {};
  }
  return {
    id: row.id,
    distributorName: row.distributor_name,
    fileFormat: row.file_format,
    columnMapping,
    dateFormat: row.date_format,
    hasHeader: row.has_header === 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function listDistributorTemplates(
  db: Database.Database,
): DistributorTemplateDto[] {
  const rows = db
    .prepare(
      `SELECT id, distributor_name, file_format, column_mapping_json, date_format, has_header, created_at, updated_at
       FROM distributor_templates
       ORDER BY distributor_name ASC`,
    )
    .all() as TemplateRow[];
  return rows.map(mapTemplateRow);
}

export function saveDistributorTemplate(
  db: Database.Database,
  input: {
    distributorName: string;
    fileFormat?: 'CSV' | 'XLSX' | 'TSV';
    columnMapping: StockImportColumnMapping;
    dateFormat?: string;
  },
): DistributorTemplateDto {
  const distributorName = input.distributorName.trim();
  if (!distributorName) {
    throw new AppError(
      400,
      'INVALID_TEMPLATE_NAME',
      'Distributor template name is required.',
    );
  }

  const fileFormat = input.fileFormat ?? 'CSV';
  const dateFormat = input.dateFormat?.trim() || 'YYYY-MM-DD';
  const mappingJson = JSON.stringify(input.columnMapping ?? {});

  db.prepare(
    `INSERT INTO distributor_templates (distributor_name, file_format, column_mapping_json, date_format, has_header)
     VALUES (?, ?, ?, ?, 1)
     ON CONFLICT(distributor_name) DO UPDATE SET
       file_format = excluded.file_format,
       column_mapping_json = excluded.column_mapping_json,
       date_format = excluded.date_format,
       updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
  ).run(distributorName, fileFormat, mappingJson, dateFormat);

  const row = db
    .prepare(
      `SELECT id, distributor_name, file_format, column_mapping_json, date_format, has_header, created_at, updated_at
       FROM distributor_templates
       WHERE distributor_name = ? COLLATE NOCASE`,
    )
    .get(distributorName) as TemplateRow;

  return mapTemplateRow(row);
}

export function detectMatchingTemplate(
  db: Database.Database,
  headers: string[],
): {
  matchedTemplate: DistributorTemplateDto | null;
  suggestedMapping: StockImportColumnMapping;
} {
  const headerSet = new Set(headers.map((h) => h.trim().toLowerCase()));
  const templates = listDistributorTemplates(db);

  let bestTemplate: DistributorTemplateDto | null = null;
  let bestScore = 0;

  for (const tpl of templates) {
    const mappedCols = Object.values(tpl.columnMapping).filter(
      (col): col is string => typeof col === 'string' && col.trim().length > 0,
    );
    if (mappedCols.length === 0) continue;

    const allPresent = mappedCols.every((col) =>
      headerSet.has(col.trim().toLowerCase()),
    );
    if (allPresent && mappedCols.length > bestScore) {
      bestScore = mappedCols.length;
      bestTemplate = tpl;
    }
  }

  if (bestTemplate) {
    return {
      matchedTemplate: bestTemplate,
      suggestedMapping: bestTemplate.columnMapping,
    };
  }

  return {
    matchedTemplate: null,
    suggestedMapping: suggestColumnMapping(headers),
  };
}

function findExistingMedicine(
  db: Database.Database,
  name: string,
  manufacturer: string,
  packSize: number,
): MedicineRow | undefined {
  if (packSize >= 1) {
    const exact = db
      .prepare(
        `SELECT id, name, salt_composition, manufacturer, pack_size
         FROM medicines
         WHERE LOWER(name) = LOWER(?)
           AND LOWER(manufacturer) = LOWER(?)
           AND pack_size = ?
         LIMIT 1`,
      )
      .get(name, manufacturer, packSize) as MedicineRow | undefined;
    if (exact) return exact;
  }

  return db
    .prepare(
      `SELECT id, name, salt_composition, manufacturer, pack_size
       FROM medicines
       WHERE LOWER(name) = LOWER(?)
       ORDER BY id ASC
       LIMIT 1`,
    )
    .get(name) as MedicineRow | undefined;
}

export function buildStockImportPreview(
  db: Database.Database,
  rawRows: Record<string, string>[],
  mapping: StockImportColumnMapping,
  getToday: () => string,
): StockImportPreviewRow[] {
  const todayIso = getToday();
  const getCell = (row: Record<string, string>, colName?: string): string => {
    if (!colName) return '';
    return row[colName] ?? '';
  };

  return rawRows.map((row, idx) => {
    const normalized = validateAndNormalizeImportInput({
      itemName: getCell(row, mapping.itemName),
      saltComposition: getCell(row, mapping.saltComposition),
      manufacturer: getCell(row, mapping.manufacturer),
      batchNo: getCell(row, mapping.batchNo),
      expiryDate: getCell(row, mapping.expiryDate),
      packSize: getCell(row, mapping.packSize),
      qty: getCell(row, mapping.qty),
      freeQty: getCell(row, mapping.freeQty),
      mrp: getCell(row, mapping.mrp),
      ptr: getCell(row, mapping.ptr),
      gstPercent: getCell(row, mapping.gstPercent),
      hsnCode: getCell(row, mapping.hsnCode),
    });

    const existingMed = normalized.itemName
      ? findExistingMedicine(
          db,
          normalized.itemName,
          normalized.manufacturer,
          normalized.packSize,
        )
      : undefined;

    let previousMrp: number | null = null;
    let previousPtr: number | null = null;
    if (existingMed) {
      const latestBatch = db
        .prepare(
          `SELECT mrp, ptr
           FROM batches
           WHERE medicine_id = ?
           ORDER BY id DESC
           LIMIT 1`,
        )
        .get(existingMed.id) as LatestBatchRow | undefined;
      if (latestBatch) {
        previousMrp = latestBatch.mrp;
        previousPtr = latestBatch.ptr;
      }
    }

    const mrpChanged =
      normalized.errors.every((e) => !e.includes('MRP')) &&
      hasPriceChangePaise(normalized.mrp, previousMrp);
    const ptrChanged =
      normalized.errors.every((e) => !e.includes('PTR')) &&
      hasPriceChangePaise(normalized.ptr, previousPtr);
    const nearExpiry =
      normalized.errors.every((e) => !e.includes('Expiry')) &&
      isNearExpiry(normalized.expiryDate, todayIso);

    return {
      rowIndex: idx + 1,
      itemName: normalized.itemName,
      saltComposition: normalized.saltComposition,
      manufacturer: normalized.manufacturer,
      batchNo: normalized.batchNo,
      expiryDate: normalized.expiryDate,
      packSize: normalized.packSize,
      qty: normalized.qty,
      freeQty: normalized.freeQty,
      qtyUnits: normalized.qtyUnits,
      mrp: normalized.mrp,
      ptr: normalized.ptr,
      mrpPaise: normalized.mrpPaise,
      ptrPaise: normalized.ptrPaise,
      gstPercent: normalized.gstPercent,
      hsnCode: normalized.hsnCode,
      isNewMedicine: !existingMed,
      mrpChanged,
      ptrChanged,
      previousMrp,
      previousPtr,
      isNearExpiry: nearExpiry,
      errors: normalized.errors,
      isValid: normalized.errors.length === 0,
      skip: normalized.errors.length > 0,
    };
  });
}

export function exportMedicineVocab(
  db: Database.Database,
  dbPath: string,
): { vocabFilePath: string; vocabCount: number } {
  const rows = db
    .prepare(
      `SELECT DISTINCT m.name
       FROM medicines m
       INNER JOIN batches b ON b.medicine_id = m.id
       WHERE m.is_active = 1 AND b.qty_units > 0
       ORDER BY m.name ASC`,
    )
    .all() as Array<{ name: string }>;

  const aliasRows = db
    .prepare(
      `SELECT DISTINCT va.alias
       FROM voice_aliases va
       INNER JOIN medicines m ON m.id = va.medicine_id
       WHERE m.is_active = 1
       ORDER BY va.alias ASC`,
    )
    .all() as Array<{ alias: string }>;

  const terms = new Set<string>();
  for (const row of rows) {
    if (row.name.trim()) {
      terms.add(row.name.trim());
    }
  }
  for (const row of aliasRows) {
    if (row.alias.trim()) {
      terms.add(row.alias.trim());
    }
  }
  for (const term of DEFAULT_VOICE_DOSAGE_TERMS) {
    terms.add(term);
  }

  const vocabDir =
    dbPath === ':memory:' ? process.cwd() : path.dirname(path.resolve(dbPath));
  fs.mkdirSync(vocabDir, { recursive: true });
  const vocabFilePath = path.join(vocabDir, 'medicine_vocab.txt');
  fs.writeFileSync(vocabFilePath, `${Array.from(terms).join(', ')}\n`, 'utf8');

  return { vocabFilePath, vocabCount: terms.size };
}

export function confirmStockImport(
  db: Database.Database,
  dbPath: string,
  items: StockImportConfirmItem[],
): StockImportConfirmResponse {
  if (!Array.isArray(items) || items.length === 0) {
    throw new AppError(
      400,
      'NO_ITEMS_TO_IMPORT',
      'At least one valid row is required to confirm import.',
    );
  }

  const runImport = db.transaction((): { medicines: number; batches: number } => {
    const touchedMedicineIds = new Set<number>();
    let importedBatches = 0;

    for (const item of items) {
      const normalized = validateAndNormalizeImportInput(item);
      if (normalized.errors.length > 0) {
        throw new AppError(
          400,
          'INVALID_IMPORT_ROW',
          `Row ${item.rowIndex}: ${normalized.errors.join(' ')}`,
          { rowIndex: item.rowIndex, errors: normalized.errors },
        );
      }

      const existingMed = findExistingMedicine(
        db,
        normalized.itemName,
        normalized.manufacturer,
        normalized.packSize,
      );

      let medicineId: number;
      if (existingMed) {
        medicineId = existingMed.id;
        db.prepare(
          `UPDATE medicines
           SET salt_composition = CASE WHEN ? <> '' THEN ? ELSE salt_composition END,
               manufacturer = CASE WHEN ? <> '' THEN ? ELSE manufacturer END,
               gst_percent = ?,
               hsn_code = CASE WHEN ? <> '' THEN ? ELSE hsn_code END,
               updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
           WHERE id = ?`,
        ).run(
          normalized.saltComposition,
          normalized.saltComposition,
          normalized.manufacturer,
          normalized.manufacturer,
          normalized.gstPercent,
          normalized.hsnCode,
          normalized.hsnCode,
          medicineId,
        );
      } else {
        const info = db
          .prepare(
            `INSERT INTO medicines (name, salt_composition, manufacturer, pack_size, gst_percent, hsn_code, unit_label)
             VALUES (?, ?, ?, ?, ?, ?, 'TABLET')`,
          )
          .run(
            normalized.itemName,
            normalized.saltComposition,
            normalized.manufacturer,
            normalized.packSize,
            normalized.gstPercent,
            normalized.hsnCode,
          );
        medicineId = Number(info.lastInsertRowid);
      }

      touchedMedicineIds.add(medicineId);

      const mrpRupees = fromPaise(normalized.mrpPaise);
      const ptrRupees = fromPaise(normalized.ptrPaise);

      db.prepare(
        `INSERT INTO batches (medicine_id, batch_no, expiry_date, mrp, ptr, qty_units)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(medicine_id, batch_no) DO UPDATE SET
           expiry_date = excluded.expiry_date,
           mrp = excluded.mrp,
           ptr = excluded.ptr,
           qty_units = batches.qty_units + excluded.qty_units,
           updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
      ).run(
        medicineId,
        normalized.batchNo,
        normalized.expiryDate,
        mrpRupees,
        ptrRupees,
        normalized.qtyUnits,
      );

      importedBatches += 1;
    }

    return {
      medicines: touchedMedicineIds.size,
      batches: importedBatches,
    };
  });

  const counts = runImport();
  const vocab = exportMedicineVocab(db, dbPath);

  return {
    importedMedicines: counts.medicines,
    importedBatches: counts.batches,
    vocabFilePath: vocab.vocabFilePath,
    vocabCount: vocab.vocabCount,
  };
}
