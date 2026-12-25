import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as XLSX from 'xlsx';
import { createApp, type AppInstance } from '../app';

describe('Stock Import API (/api/stock-import)', () => {
  let tmpDir: string;
  let dbPath: string;
  let appInstance: AppInstance;
  let authToken: string;

  beforeEach(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), '1pill-import-test-'));
    dbPath = path.join(tmpDir, 'pharmacy.sqlite');
    appInstance = createApp({
      dbPath,
      getToday: () => '2026-12-23',
    });

    const loginRes = await request(appInstance.app)
      .post('/api/auth/login')
      .send({ username: 'admin', pin: '1234' });
    expect(loginRes.status).toBe(200);
    authToken = loginRes.body.token as string;
  });

  afterEach(() => {
    appInstance.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('rejects unsupported file extensions like .pdf', async () => {
    const res = await request(appInstance.app)
      .post('/api/stock-import/parse')
      .set('Authorization', `Bearer ${authToken}`)
      .attach('file', Buffer.from('%PDF-1.4'), 'invoice.pdf');

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('UNSUPPORTED_FILE_TYPE');
  });

  it('parses CSV & XLSX, saves/auto-detects templates, previews flags, imports atomically, and writes medicine_vocab.txt', async () => {
    const csvContent = [
      'ProductName,Composition,Mfg,LotNo,ExpDate,PackSize,BilledQty,BonusQty,MRP,PTS,Tax,HSNCode',
      'Dolo 650,Paracetamol 650mg,Micro Labs,DL2699,2027-08-31,15,4,1,36.00,25.50,12,3004',
      'Calpol 500,Paracetamol 500mg,GSK,CP2701,15/02/2027,15,6,0,18.00,12.50,12,3004',
      ',Bad Salt,Unknown,B1,bad-date,0,0,0,-5,0,12,',
    ].join('\n');

    // 1. Parse CSV
    const parseRes = await request(appInstance.app)
      .post('/api/stock-import/parse')
      .set('Authorization', `Bearer ${authToken}`)
      .attach('file', Buffer.from(csvContent, 'utf8'), 'sri-balaji.csv');

    expect(parseRes.status).toBe(200);
    expect(parseRes.body.headers).toContain('ProductName');
    expect(parseRes.body.rawRows).toHaveLength(3);
    expect(parseRes.body.matchedTemplate).toBeNull();

    const mapping = {
      itemName: 'ProductName',
      saltComposition: 'Composition',
      manufacturer: 'Mfg',
      batchNo: 'LotNo',
      expiryDate: 'ExpDate',
      packSize: 'PackSize',
      qty: 'BilledQty',
      freeQty: 'BonusQty',
      mrp: 'MRP',
      ptr: 'PTS',
      gstPercent: 'Tax',
      hsnCode: 'HSNCode',
    };

    // 2. Save template
    const tplRes = await request(appInstance.app)
      .post('/api/stock-import/templates')
      .set('Authorization', `Bearer ${authToken}`)
      .send({
        distributorName: 'Sri Balaji Pharma',
        fileFormat: 'CSV',
        columnMapping: mapping,
      });
    expect(tplRes.status).toBe(201);
    expect(tplRes.body.template.distributorName).toBe('Sri Balaji Pharma');

    // 3. Re-upload XLSX with same headers -> should auto-detect template
    const wb = XLSX.utils.book_new();
    const ws = XLSX.utils.aoa_to_sheet([
      ['ProductName', 'Composition', 'Mfg', 'LotNo', 'ExpDate', 'PackSize', 'BilledQty', 'BonusQty', 'MRP', 'PTS', 'Tax', 'HSNCode'],
      ['Calpol 500', 'Paracetamol 500mg', 'GSK', 'CP2701', '15/02/2027', 15, 6, 0, 18.0, 12.5, 12, '3004'],
    ]);
    XLSX.utils.book_append_sheet(wb, ws, 'Bill');
    const xlsxBuf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;

    const parseXlsxRes = await request(appInstance.app)
      .post('/api/stock-import/parse')
      .set('Authorization', `Bearer ${authToken}`)
      .attach('file', xlsxBuf, 'sri-balaji.xlsx');

    expect(parseXlsxRes.status).toBe(200);
    expect(parseXlsxRes.body.matchedTemplate?.distributorName).toBe('Sri Balaji Pharma');

    // 4. Preview CSV rows
    const previewRes = await request(appInstance.app)
      .post('/api/stock-import/preview')
      .set('Authorization', `Bearer ${authToken}`)
      .send({
        rawRows: parseRes.body.rawRows,
        mapping,
      });

    expect(previewRes.status).toBe(200);
    const rows = previewRes.body.rows;
    expect(rows).toHaveLength(3);

    // Row 1: existing Dolo 650, MRP changed from 33.60 -> 36.00, (4+1)*15 = 75 units
    expect(rows[0].isValid).toBe(true);
    expect(rows[0].isNewMedicine).toBe(false);
    expect(rows[0].mrpChanged).toBe(true);
    expect(rows[0].qtyUnits).toBe(75);

    // Row 2: new medicine Calpol 500, expiry 2027-02-15 is within 90 days of 2026-12-23
    expect(rows[1].isValid).toBe(true);
    expect(rows[1].isNewMedicine).toBe(true);
    expect(rows[1].isNearExpiry).toBe(true);
    expect(rows[1].qtyUnits).toBe(90);

    // Row 3: invalid
    expect(rows[2].isValid).toBe(false);
    expect(rows[2].errors.length).toBeGreaterThan(0);

    // 5. Confirm valid rows only
    const validItems = rows.filter((r: { isValid: boolean }) => r.isValid);
    const confirmRes = await request(appInstance.app)
      .post('/api/stock-import/confirm')
      .set('Authorization', `Bearer ${authToken}`)
      .send({ items: validItems });

    expect(confirmRes.status).toBe(200);
    expect(confirmRes.body.importedMedicines).toBe(2);
    expect(confirmRes.body.importedBatches).toBe(2);

    // Verify batch qty_units in SQLite
    const calpolBatch = appInstance.db
      .prepare(
        `SELECT b.qty_units, b.mrp FROM batches b
         JOIN medicines m ON m.id = b.medicine_id
         WHERE m.name = 'Calpol 500' AND b.batch_no = 'CP2701'`,
      )
      .get() as { qty_units: number; mrp: number };
    expect(calpolBatch.qty_units).toBe(90);
    expect(calpolBatch.mrp).toBe(18);

    // Verify medicine_vocab.txt next to SQLite DB
    const vocabPath = path.join(tmpDir, 'medicine_vocab.txt');
    expect(fs.existsSync(vocabPath)).toBe(true);
    const vocabContent = fs.readFileSync(vocabPath, 'utf8');
    expect(vocabContent).toContain('Calpol 500');
    expect(vocabContent).toContain('Dolo 650');
    expect(vocabContent).toContain('patta');
    expect(vocabContent).toContain('goli');
  });

  it('rolls back entire SQLite transaction if any confirmed row is invalid', async () => {
    const beforeCount = (
      appInstance.db.prepare('SELECT COUNT(*) as c FROM medicines').get() as {
        c: number;
      }
    ).c;

    const res = await request(appInstance.app)
      .post('/api/stock-import/confirm')
      .set('Authorization', `Bearer ${authToken}`)
      .send({
        items: [
          {
            rowIndex: 1,
            itemName: 'Valid Med Temp',
            saltComposition: 'Test',
            manufacturer: 'TestCo',
            batchNo: 'VM01',
            expiryDate: '2028-01-31',
            packSize: 10,
            qty: 5,
            freeQty: 0,
            mrp: 50,
            ptr: 35,
            gstPercent: 12,
            hsnCode: '3004',
          },
          {
            rowIndex: 2,
            itemName: '',
            saltComposition: '',
            manufacturer: '',
            batchNo: 'BAD01',
            expiryDate: 'invalid',
            packSize: 10,
            qty: 1,
            freeQty: 0,
            mrp: 10,
            ptr: 5,
            gstPercent: 12,
            hsnCode: '3004',
          },
        ],
      });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('INVALID_IMPORT_ROW');

    const afterCount = (
      appInstance.db.prepare('SELECT COUNT(*) as c FROM medicines').get() as {
        c: number;
      }
    ).c;
    expect(afterCount).toBe(beforeCount);
  });
});
