import type Database from 'better-sqlite3';

export const REQUIRED_TABLES = [
  'users',
  'medicines',
  'batches',
  'bills',
  'bill_items',
  'voice_aliases',
  'distributor_templates',
  'customers_khata',
  'khata_ledger',
  'settings',
] as const;

export function initSchema(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL UNIQUE COLLATE NOCASE,
      pin_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'CASHIER' CHECK (role IN ('ADMIN', 'PHARMACIST', 'CASHIER')),
      display_name TEXT,
      is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );

    CREATE TABLE IF NOT EXISTS medicines (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      salt_composition TEXT NOT NULL DEFAULT '',
      manufacturer TEXT NOT NULL DEFAULT '',
      pack_size INTEGER NOT NULL CHECK (pack_size >= 1),
      gst_percent REAL NOT NULL DEFAULT 12.0 CHECK (gst_percent >= 0 AND gst_percent <= 100),
      hsn_code TEXT NOT NULL DEFAULT '3004',
      unit_label TEXT NOT NULL DEFAULT 'TABLET' CHECK (unit_label IN ('TABLET', 'CAPSULE', 'UNIT')),
      is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      UNIQUE (name, manufacturer, pack_size)
    );
    CREATE INDEX IF NOT EXISTS idx_medicines_name ON medicines(name);
    CREATE INDEX IF NOT EXISTS idx_medicines_salt ON medicines(salt_composition);

    CREATE TABLE IF NOT EXISTS batches (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      medicine_id INTEGER NOT NULL REFERENCES medicines(id) ON DELETE CASCADE,
      batch_no TEXT NOT NULL,
      expiry_date TEXT NOT NULL,
      mrp REAL NOT NULL CHECK (mrp >= 0),
      ptr REAL NOT NULL CHECK (ptr >= 0),
      qty_units INTEGER NOT NULL DEFAULT 0 CHECK (qty_units >= 0),
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      UNIQUE (medicine_id, batch_no)
    );
    CREATE INDEX IF NOT EXISTS idx_batches_fefo ON batches(medicine_id, expiry_date ASC, id ASC);

    CREATE TABLE IF NOT EXISTS customers_khata (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      phone TEXT UNIQUE,
      address TEXT,
      credit_limit REAL NOT NULL DEFAULT 0 CHECK (credit_limit >= 0),
      current_balance REAL NOT NULL DEFAULT 0,
      is_active INTEGER NOT NULL DEFAULT 1 CHECK (is_active IN (0, 1)),
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );
    CREATE INDEX IF NOT EXISTS idx_customers_khata_name ON customers_khata(name);

    CREATE TABLE IF NOT EXISTS bills (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      bill_number TEXT UNIQUE,
      status TEXT NOT NULL DEFAULT 'DRAFT' CHECK (status IN ('DRAFT', 'HELD', 'PAID', 'UDHAAR')),
      payment_mode TEXT CHECK (payment_mode IS NULL OR payment_mode IN ('CASH', 'UPI', 'CARD', 'CREDIT', 'MIXED')),
      customer_id INTEGER REFERENCES customers_khata(id) ON DELETE SET NULL,
      customer_name TEXT,
      customer_phone TEXT,
      subtotal_amount REAL NOT NULL DEFAULT 0 CHECK (subtotal_amount >= 0),
      discount_amount REAL NOT NULL DEFAULT 0 CHECK (discount_amount >= 0),
      tax_amount REAL NOT NULL DEFAULT 0 CHECK (tax_amount >= 0),
      total_amount REAL NOT NULL DEFAULT 0 CHECK (total_amount >= 0),
      notes TEXT,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );
    CREATE INDEX IF NOT EXISTS idx_bills_status_updated ON bills(status, updated_at DESC);

    CREATE TABLE IF NOT EXISTS bill_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      bill_id INTEGER NOT NULL REFERENCES bills(id) ON DELETE CASCADE,
      medicine_id INTEGER NOT NULL REFERENCES medicines(id) ON DELETE RESTRICT,
      batch_id INTEGER NOT NULL REFERENCES batches(id) ON DELETE RESTRICT,
      requested_qty INTEGER NOT NULL CHECK (requested_qty >= 1),
      qty_units INTEGER NOT NULL CHECK (qty_units >= 1),
      unit_type TEXT NOT NULL CHECK (unit_type IN ('STRIP', 'TABLET', 'UNIT')),
      pack_size_snapshot INTEGER NOT NULL CHECK (pack_size_snapshot >= 1),
      mrp_snapshot REAL NOT NULL CHECK (mrp_snapshot >= 0),
      unit_price REAL NOT NULL CHECK (unit_price >= 0),
      gst_percent REAL NOT NULL DEFAULT 12.0 CHECK (gst_percent >= 0),
      line_total REAL NOT NULL CHECK (line_total >= 0),
      voice_spoken_text TEXT DEFAULT NULL,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );
    CREATE INDEX IF NOT EXISTS idx_bill_items_bill_id ON bill_items(bill_id);
    CREATE INDEX IF NOT EXISTS idx_bill_items_batch_id ON bill_items(batch_id);

    CREATE TABLE IF NOT EXISTS voice_aliases (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      alias TEXT NOT NULL UNIQUE COLLATE NOCASE,
      medicine_id INTEGER NOT NULL REFERENCES medicines(id) ON DELETE CASCADE,
      default_unit_type TEXT CHECK (default_unit_type IS NULL OR default_unit_type IN ('STRIP', 'TABLET', 'UNIT')),
      confidence_boost REAL NOT NULL DEFAULT 1.0,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );
    CREATE INDEX IF NOT EXISTS idx_voice_aliases_medicine ON voice_aliases(medicine_id);

    CREATE TABLE IF NOT EXISTS distributor_templates (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      distributor_name TEXT NOT NULL UNIQUE COLLATE NOCASE,
      file_format TEXT NOT NULL DEFAULT 'CSV' CHECK (file_format IN ('CSV', 'XLSX', 'TSV')),
      column_mapping_json TEXT NOT NULL,
      date_format TEXT NOT NULL DEFAULT 'YYYY-MM-DD',
      has_header INTEGER NOT NULL DEFAULT 1 CHECK (has_header IN (0, 1)),
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );

    CREATE TABLE IF NOT EXISTS khata_ledger (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      customer_id INTEGER NOT NULL REFERENCES customers_khata(id) ON DELETE CASCADE,
      bill_id INTEGER REFERENCES bills(id) ON DELETE SET NULL,
      entry_type TEXT NOT NULL CHECK (entry_type IN ('DEBIT', 'CREDIT', 'ADJUSTMENT')),
      amount REAL NOT NULL CHECK (amount > 0),
      balance_after REAL NOT NULL,
      payment_mode TEXT CHECK (payment_mode IS NULL OR payment_mode IN ('CASH', 'UPI', 'CARD', 'ADJUSTMENT')),
      note TEXT,
      created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
      created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );
    CREATE INDEX IF NOT EXISTS idx_khata_ledger_customer ON khata_ledger(customer_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      value_type TEXT NOT NULL DEFAULT 'STRING' CHECK (value_type IN ('STRING', 'NUMBER', 'BOOLEAN', 'JSON')),
      description TEXT,
      updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
    );
  `);

  const billItemCols = db
    .prepare('PRAGMA table_info(bill_items)')
    .all() as Array<{ name: string }>;
  if (!billItemCols.some((col) => col.name === 'voice_spoken_text')) {
    db.exec('ALTER TABLE bill_items ADD COLUMN voice_spoken_text TEXT DEFAULT NULL');
  }
}
