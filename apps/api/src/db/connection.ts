import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

export interface DatabaseConnection {
  db: Database.Database;
  dbPath: string;
}

export function resolveDbPath(explicitDbPath?: string): string {
  const candidate = explicitDbPath?.trim();
  if (candidate) {
    return candidate === ':memory:' ? ':memory:' : path.resolve(candidate);
  }

  const envDbPath = process.env.DB_PATH?.trim();
  if (envDbPath) {
    return envDbPath === ':memory:' ? ':memory:' : path.resolve(envDbPath);
  }

  const dataDir =
    process.env.ONEPILL_DATA_DIR?.trim() || process.env.DATA_DIR?.trim();
  if (dataDir) {
    return path.join(path.resolve(dataDir), '1pill-pharmacy.db');
  }

  const appData = process.env.APPDATA?.trim();
  if (appData) {
    return path.join(
      path.resolve(appData),
      '1pill-voice-offline',
      'data',
      '1pill-pharmacy.db',
    );
  }

  return path.join(
    os.homedir(),
    '.1pill-voice-offline',
    'data',
    '1pill-pharmacy.db',
  );
}

export function openDatabase(explicitDbPath?: string): DatabaseConnection {
  const dbPath = resolveDbPath(explicitDbPath);
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }

  const db = new Database(dbPath);
  db.pragma('foreign_keys = ON');
  if (dbPath !== ':memory:') {
    db.pragma('journal_mode = WAL');
  }
  db.pragma('synchronous = FULL');
  db.pragma('busy_timeout = 5000');

  return { db, dbPath };
}
