import type Database from 'better-sqlite3';
import { hashPin } from '../auth/pin';

interface SeedBatchSpec {
  batchNo: string;
  expiryDate: string;
  mrp: number;
  ptr: number;
  qty: number;
  free: number;
}

interface SeedMedicineSpec {
  name: string;
  saltComposition: string;
  manufacturer: string;
  packSize: number;
  gstPercent: number;
  hsnCode: string;
  unitLabel: 'TABLET' | 'CAPSULE' | 'UNIT';
  aliases: string[];
  batches: SeedBatchSpec[];
}

const SEED_MEDICINES: SeedMedicineSpec[] = [
  {
    name: 'Dolo 650',
    saltComposition: 'Paracetamol 650mg',
    manufacturer: 'Micro Labs',
    packSize: 15,
    gstPercent: 12,
    hsnCode: '3004',
    unitLabel: 'TABLET',
    aliases: ['dolo', 'dolo 650'],
    batches: [
      // Expired test batch (2 strips = 30 units)
      {
        batchNo: 'DL2509',
        expiryDate: '2025-09-30',
        mrp: 31.5,
        ptr: 22.0,
        qty: 2,
        free: 0,
      },
      // Earliest non-expired batch (3 strips = 45 units)
      {
        batchNo: 'DL2600',
        expiryDate: '2027-03-31',
        mrp: 33.6,
        ptr: 24.0,
        qty: 3,
        free: 0,
      },
      // Exact CSV row: Qty 10 + Free 1 = 11 * 15 = 165 units
      {
        batchNo: 'DL2601',
        expiryDate: '2027-08-31',
        mrp: 33.6,
        ptr: 24.0,
        qty: 10,
        free: 1,
      },
    ],
  },
  {
    name: 'Pan-D',
    saltComposition: 'Pantoprazole + Domperidone',
    manufacturer: 'Alkem',
    packSize: 15,
    gstPercent: 12,
    hsnCode: '3004',
    unitLabel: 'CAPSULE',
    aliases: ['pan d', 'pand'],
    batches: [
      // Exact CSV row: Qty 5 + Free 0 = 5 * 15 = 75 units
      {
        batchNo: 'PD2612',
        expiryDate: '2027-02-15',
        mrp: 220.0,
        ptr: 155.0,
        qty: 5,
        free: 0,
      },
      {
        batchNo: 'PD2704',
        expiryDate: '2027-10-31',
        mrp: 220.0,
        ptr: 155.0,
        qty: 4,
        free: 0,
      },
    ],
  },
  {
    name: 'Augmentin 625 Duo',
    saltComposition: 'Amoxycillin + Clavulanic Acid',
    manufacturer: 'GSK',
    packSize: 10,
    gstPercent: 12,
    hsnCode: '3004',
    unitLabel: 'TABLET',
    aliases: ['augmentin', 'augmentin 625'],
    batches: [
      {
        batchNo: 'AG790',
        expiryDate: '2027-05-31',
        mrp: 215.0,
        ptr: 156.0,
        qty: 2,
        free: 0,
      },
      // Exact CSV row: Qty 8 + Free 0 = 8 * 10 = 80 units
      {
        batchNo: 'AG882',
        expiryDate: '2028-01-31',
        mrp: 223.0,
        ptr: 162.0,
        qty: 8,
        free: 0,
      },
    ],
  },
  {
    name: 'Telma 40',
    saltComposition: 'Telmisartan 40mg',
    manufacturer: 'Glenmark',
    packSize: 15,
    gstPercent: 12,
    hsnCode: '3004',
    unitLabel: 'TABLET',
    aliases: ['telma', 'telma 40'],
    batches: [
      {
        batchNo: 'TM2603',
        expiryDate: '2027-06-30',
        mrp: 185.0,
        ptr: 132.0,
        qty: 6,
        free: 0,
      },
      {
        batchNo: 'TM2701',
        expiryDate: '2028-03-31',
        mrp: 185.0,
        ptr: 132.0,
        qty: 10,
        free: 0,
      },
    ],
  },
  {
    name: 'Azithral 500',
    saltComposition: 'Azithromycin 500mg',
    manufacturer: 'Alembic',
    packSize: 5,
    gstPercent: 12,
    hsnCode: '3004',
    unitLabel: 'TABLET',
    aliases: ['azithral', 'azithral 500'],
    batches: [
      {
        batchNo: 'AZ2604',
        expiryDate: '2027-04-30',
        mrp: 131.5,
        ptr: 94.0,
        qty: 10,
        free: 0,
      },
      {
        batchNo: 'AZ2708',
        expiryDate: '2028-02-29',
        mrp: 131.5,
        ptr: 94.0,
        qty: 8,
        free: 0,
      },
    ],
  },
];

export function seedDatabase(db: Database.Database): void {
  const runSeed = db.transaction(() => {
    const existingAdmin = db
      .prepare('SELECT id FROM users WHERE username = ?')
      .get('admin') as { id: number } | undefined;

    if (!existingAdmin) {
      db.prepare(
        `INSERT INTO users (username, pin_hash, role, display_name, is_active)
         VALUES (?, ?, 'ADMIN', ?, 1)`,
      ).run('admin', hashPin('1234'), 'Pharmacy Admin');
    }

    const seedMarker = db
      .prepare('SELECT value FROM settings WHERE key = ?')
      .get('seed_v1_completed') as { value: string } | undefined;

    if (seedMarker?.value === 'true') {
      return;
    }

    const insertMedicine = db.prepare(
      `INSERT INTO medicines (name, salt_composition, manufacturer, pack_size, gst_percent, hsn_code, unit_label, is_active)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1)
       ON CONFLICT (name, manufacturer, pack_size) DO NOTHING`,
    );
    const findMedicine = db.prepare(
      `SELECT id FROM medicines WHERE name = ? AND manufacturer = ? AND pack_size = ?`,
    );
    const insertBatch = db.prepare(
      `INSERT INTO batches (medicine_id, batch_no, expiry_date, mrp, ptr, qty_units)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT (medicine_id, batch_no) DO NOTHING`,
    );
    const insertAlias = db.prepare(
      `INSERT INTO voice_aliases (alias, medicine_id, default_unit_type, confidence_boost)
       VALUES (?, ?, 'STRIP', 1.2)
       ON CONFLICT (alias) DO NOTHING`,
    );

    for (const med of SEED_MEDICINES) {
      insertMedicine.run(
        med.name,
        med.saltComposition,
        med.manufacturer,
        med.packSize,
        med.gstPercent,
        med.hsnCode,
        med.unitLabel,
      );
      const medRow = findMedicine.get(
        med.name,
        med.manufacturer,
        med.packSize,
      ) as { id: number } | undefined;

      if (!medRow) {
        throw new Error(`Failed to resolve seeded medicine row for ${med.name}`);
      }

      for (const batch of med.batches) {
        const qtyUnits = (batch.qty + batch.free) * med.packSize;
        insertBatch.run(
          medRow.id,
          batch.batchNo,
          batch.expiryDate,
          batch.mrp,
          batch.ptr,
          qtyUnits,
        );
      }

      for (const alias of med.aliases) {
        insertAlias.run(alias, medRow.id);
      }
    }

    const defaultCsvMapping = {
      name: 'Item Name',
      saltComposition: 'Salt',
      manufacturer: 'Company',
      batchNo: 'Batch',
      expiryDate: 'Expiry',
      packSize: 'Pack',
      qty: 'Qty',
      free: 'Free',
      mrp: 'MRP',
      ptr: 'PTR',
      gstPercent: 'GST',
    };

    db.prepare(
      `INSERT INTO distributor_templates (distributor_name, file_format, column_mapping_json, date_format, has_header)
       VALUES (?, 'CSV', ?, 'YYYY-MM-DD', 1)
       ON CONFLICT (distributor_name) DO NOTHING`,
    ).run('Default Indian CSV', JSON.stringify(defaultCsvMapping));

    const insertSetting = db.prepare(
      `INSERT INTO settings (key, value, value_type, description)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (key) DO NOTHING`,
    );

    insertSetting.run(
      'store_name',
      '1Pill Pharmacy',
      'STRING',
      'Pharmacy display name',
    );
    insertSetting.run('currency', 'INR', 'STRING', 'Billing currency code');
    insertSetting.run(
      'bill_prefix',
      'INV',
      'STRING',
      'Invoice number prefix',
    );
    db.prepare(
      `INSERT INTO settings (key, value, value_type, description)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (key) DO UPDATE SET
         value = excluded.value,
         value_type = excluded.value_type,
         updated_at = (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`,
    ).run(
      'seed_v1_completed',
      'true',
      'BOOLEAN',
      'Initial seed completion guard',
    );
  });

  runSeed();
}
