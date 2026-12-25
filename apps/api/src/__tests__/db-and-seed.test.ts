import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  REQUIRED_TABLES,
  initSchema,
  openDatabase,
  resolveDbPath,
  seedDatabase,
} from '../db';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), '1pill-api-db-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  delete process.env.DB_PATH;
  delete process.env.ONEPILL_DATA_DIR;
  delete process.env.DATA_DIR;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('SQLite path resolution, 10-table schema, and idempotent seeding', () => {
  it('resolves dbPath in priority order: explicit -> DB_PATH -> ONEPILL_DATA_DIR -> DATA_DIR -> APPDATA', () => {
    const prevAppData = process.env.APPDATA;
    try {
      const d1 = createTempDir();
      const d2 = createTempDir();
      const explicit = path.join(d1, 'custom.db');
      process.env.DB_PATH = path.join(d2, 'env.db');
      process.env.ONEPILL_DATA_DIR = d1;

      expect(resolveDbPath(':memory:')).toBe(':memory:');
      expect(resolveDbPath(explicit)).toBe(path.resolve(explicit));
      expect(resolveDbPath()).toBe(path.resolve(process.env.DB_PATH));

      delete process.env.DB_PATH;
      expect(resolveDbPath()).toBe(path.join(path.resolve(d1), '1pill-pharmacy.db'));

      delete process.env.ONEPILL_DATA_DIR;
      process.env.DATA_DIR = d2;
      expect(resolveDbPath()).toBe(path.join(path.resolve(d2), '1pill-pharmacy.db'));

      delete process.env.DATA_DIR;
      process.env.APPDATA = d1;
      expect(resolveDbPath()).toBe(
        path.join(path.resolve(d1), '1pill-voice-offline', 'data', '1pill-pharmacy.db'),
      );
    } finally {
      if (prevAppData === undefined) {
        delete process.env.APPDATA;
      } else {
        process.env.APPDATA = prevAppData;
      }
    }
  });

  it('creates SQLite DB in ONEPILL_DATA_DIR with all 10 tables and required pragmas', () => {
    const dataDir = createTempDir();
    process.env.ONEPILL_DATA_DIR = dataDir;

    const { db, dbPath } = openDatabase();
    try {
      expect(dbPath).toBe(path.join(dataDir, '1pill-pharmacy.db'));
      expect(fs.existsSync(dbPath)).toBe(true);

      initSchema(db);

      const fk = db.pragma('foreign_keys', { simple: true });
      const journalMode = db.pragma('journal_mode', { simple: true });
      const synchronous = db.pragma('synchronous', { simple: true });
      const busyTimeout = db.pragma('busy_timeout', { simple: true });

      expect(fk).toBe(1);
      expect(String(journalMode).toLowerCase()).toBe('wal');
      expect(synchronous).toBe(2); // FULL
      expect(busyTimeout).toBe(5000);

      const tables = db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
        )
        .all() as Array<{ name: string }>;
      const tableNames = tables.map((t) => t.name);

      for (const required of REQUIRED_TABLES) {
        expect(tableNames).toContain(required);
      }
      expect(tableNames).toHaveLength(10);

      // Verify FK enforcement rejects orphan batch
      expect(() =>
        db
          .prepare(
            "INSERT INTO batches (medicine_id, batch_no, expiry_date, mrp, ptr, qty_units) VALUES (99999, 'BAD', '2027-01-01', 10, 5, 10)",
          )
          .run(),
      ).toThrow(/FOREIGN KEY/i);
    } finally {
      db.close();
    }
  });

  it('seeds admin/1234, 5 Indian medicines, 11 batches with CSV (Qty+Free)*Pack conversion, and is idempotent', () => {
    const dataDir = createTempDir();
    const { db } = openDatabase(path.join(dataDir, '1pill-pharmacy.db'));
    try {
      initSchema(db);
      seedDatabase(db);

      const users = db.prepare('SELECT username, pin_hash, role FROM users').all() as Array<{
        username: string;
        pin_hash: string;
        role: string;
      }>;
      expect(users).toHaveLength(1);
      expect(users[0].username).toBe('admin');
      expect(users[0].role).toBe('ADMIN');
      expect(users[0].pin_hash).not.toBe('1234');
      expect(users[0].pin_hash).toMatch(/^scrypt:16384:8:1:[0-9a-f]{32}:[0-9a-f]{128}$/);

      const medCount = (
        db.prepare('SELECT COUNT(*) AS cnt FROM medicines').get() as { cnt: number }
      ).cnt;
      const batchCount = (
        db.prepare('SELECT COUNT(*) AS cnt FROM batches').get() as { cnt: number }
      ).cnt;
      expect(medCount).toBe(5);
      expect(batchCount).toBe(11);

      const dl2601 = db
        .prepare("SELECT qty_units, mrp, ptr FROM batches WHERE batch_no = 'DL2601'")
        .get() as { qty_units: number; mrp: number; ptr: number };
      expect(dl2601).toEqual({ qty_units: 165, mrp: 33.6, ptr: 24 });

      const pd2612 = db
        .prepare("SELECT qty_units, mrp, ptr FROM batches WHERE batch_no = 'PD2612'")
        .get() as { qty_units: number; mrp: number; ptr: number };
      expect(pd2612).toEqual({ qty_units: 75, mrp: 220, ptr: 155 });

      const ag882 = db
        .prepare("SELECT qty_units, mrp, ptr FROM batches WHERE batch_no = 'AG882'")
        .get() as { qty_units: number; mrp: number; ptr: number };
      expect(ag882).toEqual({ qty_units: 80, mrp: 223, ptr: 162 });

      const seedFlag = db
        .prepare("SELECT value FROM settings WHERE key = 'seed_v1_completed'")
        .get() as { value: string };
      expect(seedFlag.value).toBe('true');

      // Simulate real stock deduction and re-seed — stock must NOT be overwritten
      db.prepare("UPDATE batches SET qty_units = 100 WHERE batch_no = 'DL2601'").run();
      seedDatabase(db);

      const afterReseed = db
        .prepare("SELECT qty_units FROM batches WHERE batch_no = 'DL2601'")
        .get() as { qty_units: number };
      expect(afterReseed.qty_units).toBe(100);
      expect(
        (db.prepare('SELECT COUNT(*) AS cnt FROM medicines').get() as { cnt: number }).cnt,
      ).toBe(5);
      expect(
        (db.prepare('SELECT COUNT(*) AS cnt FROM batches').get() as { cnt: number }).cnt,
      ).toBe(11);
    } finally {
      db.close();
    }
  });
});
