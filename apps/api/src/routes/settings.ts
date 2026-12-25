import type Database from 'better-sqlite3';
import { Router } from 'express';
import {
  getAllSettings,
  getVoiceSettings,
  updateSettings,
} from '../services';

async function syncVoiceConfigToWorker(db: Database.Database): Promise<void> {
  const workerBase = process.env.ONEPILL_VOICE_WORKER_URL?.trim().replace(
    /\/+$/,
    '',
  );
  if (!workerBase) {
    return;
  }

  const voice = getVoiceSettings(db);
  try {
    await fetch(`${workerBase}/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        speakerMode: voice.speakerMode,
        whisperModel: voice.whisperModel,
        microphoneDevice: voice.microphoneDevice,
      }),
      signal: AbortSignal.timeout(1000),
    });
  } catch {
    // Non-fatal if Python voice worker is offline
  }
}

export function createSettingsRouter(db: Database.Database): Router {
  const router = Router();

  router.get('/', (_req, res, next) => {
    try {
      const settings = getAllSettings(db);
      res.status(200).json({ settings });
    } catch (err) {
      next(err);
    }
  });

  const handleUpdate = async (
    req: Parameters<Parameters<typeof router.patch>[1]>[0],
    res: Parameters<Parameters<typeof router.patch>[1]>[1],
    next: Parameters<Parameters<typeof router.patch>[1]>[2],
  ) => {
    try {
      const settings = updateSettings(db, req.body);
      await syncVoiceConfigToWorker(db);
      res.status(200).json({ settings });
    } catch (err) {
      next(err);
    }
  };

  router.patch('/', handleUpdate);
  router.put('/', handleUpdate);

  return router;
}
