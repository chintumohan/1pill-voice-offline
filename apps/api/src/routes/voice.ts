import type Database from 'better-sqlite3';
import { Router } from 'express';
import type { UnitType } from '@1pill/shared';
import {
  AppError,
  downloadVoiceModel,
  executeVoiceCommand,
  getVoiceDevices,
  getVoiceModelStatus,
  getVoiceStatus,
  listVoiceAliases,
  localTodayIsoDate,
  setVoiceListening,
  testSpeakerDucking,
  upsertVoiceAlias,
} from '../services';

export function createVoiceRouter(
  db: Database.Database,
  dbPath: string,
  getToday: () => string = localTodayIsoDate,
): Router {
  const router = Router();

  router.get('/status', async (_req, res, next) => {
    try {
      const status = await getVoiceStatus(db);
      res.status(200).json(status);
    } catch (err) {
      next(err);
    }
  });

  router.get('/devices', async (_req, res, next) => {
    try {
      const result = await getVoiceDevices();
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/test-speaker-ducking', async (req, res, next) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const message =
        typeof body.message === 'string' && body.message.trim()
          ? body.message.trim()
          : undefined;
      const result = await testSpeakerDucking(message);
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/listen', async (req, res, next) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      if (typeof body.active !== 'boolean') {
        throw new AppError(
          400,
          'INVALID_INPUT',
          'active must be a boolean.',
        );
      }
      const rawAuth = req.headers.authorization;
      const authToken =
        typeof rawAuth === 'string' && rawAuth.trim()
          ? rawAuth.trim().replace(/^Bearer\s+/i, '').trim() || undefined
          : req.authToken;
      const result = await setVoiceListening(
        db,
        dbPath,
        body.active,
        authToken,
      );
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/command', async (req, res, next) => {
    try {
      const userId = req.user!.id;
      const body = (req.body ?? {}) as Record<string, unknown>;
      const result = await executeVoiceCommand(
        db,
        userId,
        {
          transcript: body.transcript as string,
          allowSplit: body.allowSplit === true,
        },
        getToday(),
      );
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.get('/aliases', (_req, res, next) => {
    try {
      const aliases = listVoiceAliases(db);
      res.status(200).json({ aliases });
    } catch (err) {
      next(err);
    }
  });

  router.post('/aliases', (req, res, next) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const alias = upsertVoiceAlias(db, dbPath, {
        spokenText: body.spokenText as string,
        medicineId: body.medicineId as number,
        defaultUnitType:
          (body.defaultUnitType as UnitType | null | undefined) ?? null,
      });
      res.status(201).json({ alias });
    } catch (err) {
      next(err);
    }
  });

  router.get('/models/status', async (req, res, next) => {
    try {
      const model =
        typeof req.query.model === 'string' ? req.query.model : undefined;
      const result = await getVoiceModelStatus(db, model);
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.post('/models/download', async (req, res, next) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const model = typeof body.model === 'string' ? body.model : undefined;
      const result = await downloadVoiceModel(db, model);
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
