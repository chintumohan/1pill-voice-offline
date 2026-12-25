import type Database from 'better-sqlite3';
import { Router } from 'express';
import {
  AppError,
  getMedicineById,
  listMedicines,
  localTodayIsoDate,
} from '../services';

export function createMedicinesRouter(
  db: Database.Database,
  getToday: () => string = localTodayIsoDate,
): Router {
  const router = Router();

  router.get('/', (req, res, next) => {
    try {
      const q = typeof req.query.q === 'string' ? req.query.q : '';
      const includeExpired = req.query.includeExpired === 'true';
      const medicines = listMedicines(db, {
        q,
        includeExpired,
        asOfDate: getToday(),
      });
      res.status(200).json({ medicines });
    } catch (err) {
      next(err);
    }
  });

  router.get('/:id', (req, res, next) => {
    try {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || id < 1) {
        throw new AppError(400, 'INVALID_INPUT', 'Invalid medicine id.');
      }
      const includeExpired = req.query.includeExpired === 'true';
      const medicine = getMedicineById(db, id, {
        includeExpired,
        asOfDate: getToday(),
      });
      if (!medicine) {
        throw new AppError(
          404,
          'MEDICINE_NOT_FOUND',
          `Medicine ${id} was not found.`,
        );
      }
      res.status(200).json({ medicine });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
