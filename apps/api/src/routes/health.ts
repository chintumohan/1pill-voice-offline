import type Database from 'better-sqlite3';
import { Router } from 'express';

export function createHealthRouter(
  db: Database.Database,
  dbPath: string,
): Router {
  const router = Router();

  router.get('/', (_req, res, next) => {
    try {
      const ping = db.prepare('SELECT 1 AS ok').get() as
        | { ok: number }
        | undefined;
      const seedRow = db
        .prepare("SELECT value FROM settings WHERE key = 'seed_v1_completed'")
        .get() as { value: string } | undefined;

      res.status(200).json({
        ok: ping?.ok === 1,
        status: 'ok',
        db: 'connected',
        seeded: seedRow?.value === 'true',
        dbPath,
      });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
