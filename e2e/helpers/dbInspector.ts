import Database from 'better-sqlite3';

export function openDbReadOnly(dbPath: string): Database.Database {
  return new Database(dbPath, { readonly: true, fileMustExist: true });
}

export function withDbReadOnly<T>(
  dbPath: string,
  fn: (db: Database.Database) => T,
): T {
  const db = openDbReadOnly(dbPath);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

export function getTableNames(dbPath: string): string[] {
  return withDbReadOnly(dbPath, (db) => {
    const rows = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC",
      )
      .all() as Array<{ name: string }>;
    return rows.map((row) => row.name);
  });
}

export function getTableColumns(dbPath: string, tableName: string): string[] {
  return withDbReadOnly(dbPath, (db) => {
    const rows = db.prepare(`PRAGMA table_info(${tableName})`).all() as Array<{
      name: string;
    }>;
    return rows.map((row) => row.name);
  });
}

export function getPragmaValue(
  dbPath: string,
  pragmaName: string,
): string | number | undefined {
  return withDbReadOnly(dbPath, (db) => {
    const row = db.prepare(`PRAGMA ${pragmaName}`).get() as
      | Record<string, string | number>
      | undefined;
    if (!row) {
      return undefined;
    }
    const keys = Object.keys(row);
    return keys.length > 0 ? row[keys[0]] : undefined;
  });
}

export function queryAll<T = Record<string, unknown>>(
  dbPath: string,
  sql: string,
  params: unknown[] = [],
): T[] {
  return withDbReadOnly(dbPath, (db) => {
    return db.prepare(sql).all(...params) as T[];
  });
}

export function queryOne<T = Record<string, unknown>>(
  dbPath: string,
  sql: string,
  params: unknown[] = [],
): T | undefined {
  return withDbReadOnly(dbPath, (db) => {
    return db.prepare(sql).get(...params) as T | undefined;
  });
}
