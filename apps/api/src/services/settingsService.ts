import type Database from 'better-sqlite3';
import type { SpeakerFeedbackMode, WhisperModelSize } from '@1pill/shared';
import { AppError } from './errors';

interface SettingRow {
  key: string;
  value: string;
  value_type: 'STRING' | 'NUMBER' | 'BOOLEAN' | 'JSON';
}

export const VALID_SPEAKER_MODES: ReadonlySet<SpeakerFeedbackMode> = new Set([
  'VOICE_CHIME',
  'CHIME_ONLY',
  'MUTE_TOTALS',
]);

export const VALID_WHISPER_MODELS: ReadonlySet<WhisperModelSize> = new Set([
  'base',
  'small',
  'medium',
  'large-v3-turbo',
]);

export interface VoiceSettingsSnapshot {
  speakerMode: SpeakerFeedbackMode;
  whisperModel: WhisperModelSize;
  microphoneDevice: string;
}

const DEFAULT_VOICE_SETTINGS: Record<string, string> = {
  voice_speaker_mode: 'VOICE_CHIME',
  voice_whisper_model: 'small',
  voice_microphone_device: 'default',
};

const PROTECTED_SETTINGS = new Set(['seed_v1_completed']);

export function getAllSettings(
  db: Database.Database,
): Record<string, unknown> {
  const rows = db
    .prepare('SELECT key, value, value_type FROM settings ORDER BY key ASC')
    .all() as SettingRow[];

  const result: Record<string, unknown> = {
    ...DEFAULT_VOICE_SETTINGS,
  };
  for (const row of rows) {
    switch (row.value_type) {
      case 'NUMBER': {
        const parsed = Number(row.value);
        result[row.key] = Number.isFinite(parsed) ? parsed : row.value;
        break;
      }
      case 'BOOLEAN':
        result[row.key] = row.value === 'true';
        break;
      case 'JSON':
        try {
          result[row.key] = JSON.parse(row.value);
        } catch {
          result[row.key] = row.value;
        }
        break;
      default:
        result[row.key] = row.value;
        break;
    }
  }

  return result;
}

export function getVoiceSettings(db: Database.Database): VoiceSettingsSnapshot {
  const all = getAllSettings(db);
  const rawMode = all.voice_speaker_mode;
  const rawModel = all.voice_whisper_model;
  const rawMic = all.voice_microphone_device;

  const speakerMode: SpeakerFeedbackMode =
    typeof rawMode === 'string' &&
    VALID_SPEAKER_MODES.has(rawMode as SpeakerFeedbackMode)
      ? (rawMode as SpeakerFeedbackMode)
      : 'VOICE_CHIME';

  const whisperModel: WhisperModelSize =
    typeof rawModel === 'string' &&
    VALID_WHISPER_MODELS.has(rawModel as WhisperModelSize)
      ? (rawModel as WhisperModelSize)
      : 'small';

  const microphoneDevice =
    typeof rawMic === 'string' && rawMic.trim().length > 0
      ? rawMic.trim()
      : 'default';

  return {
    speakerMode,
    whisperModel,
    microphoneDevice,
  };
}

export function updateSettings(
  db: Database.Database,
  updates: unknown,
): Record<string, unknown> {
  if (!updates || typeof updates !== 'object' || Array.isArray(updates)) {
    throw new AppError(
      400,
      'INVALID_INPUT',
      'Settings payload must be a JSON object.',
    );
  }

  const entries = Object.entries(updates as Record<string, unknown>);
  if (entries.length === 0) {
    throw new AppError(
      400,
      'INVALID_INPUT',
      'At least one setting key must be provided.',
    );
  }

  const prepared: Array<{
    key: string;
    value: string;
    valueType: 'STRING' | 'NUMBER' | 'BOOLEAN' | 'JSON';
  }> = [];

  for (const [rawKey, rawValue] of entries) {
    const key = rawKey.trim();
    if (!key || !/^[a-zA-Z0-9_.-]{1,64}$/.test(key)) {
      throw new AppError(
        400,
        'INVALID_INPUT',
        `Invalid setting key "${rawKey}".`,
      );
    }
    if (PROTECTED_SETTINGS.has(key)) {
      throw new AppError(
        400,
        'INVALID_INPUT',
        `Setting "${key}" is read-only.`,
      );
    }

    if (key === 'voice_speaker_mode') {
      if (
        typeof rawValue !== 'string' ||
        !VALID_SPEAKER_MODES.has(rawValue as SpeakerFeedbackMode)
      ) {
        throw new AppError(
          400,
          'INVALID_INPUT',
          'voice_speaker_mode must be VOICE_CHIME, CHIME_ONLY, or MUTE_TOTALS.',
        );
      }
      prepared.push({ key, value: rawValue, valueType: 'STRING' });
      continue;
    }

    if (key === 'voice_whisper_model') {
      if (
        typeof rawValue !== 'string' ||
        !VALID_WHISPER_MODELS.has(rawValue as WhisperModelSize)
      ) {
        throw new AppError(
          400,
          'INVALID_INPUT',
          'voice_whisper_model must be base, small, medium, or large-v3-turbo.',
        );
      }
      prepared.push({ key, value: rawValue, valueType: 'STRING' });
      continue;
    }

    if (key === 'voice_microphone_device') {
      if (typeof rawValue !== 'string') {
        throw new AppError(
          400,
          'INVALID_INPUT',
          'voice_microphone_device must be a string.',
        );
      }
      const trimmed = rawValue.trim() || 'default';
      prepared.push({ key, value: trimmed, valueType: 'STRING' });
      continue;
    }

    if (typeof rawValue === 'string') {
      prepared.push({ key, value: rawValue, valueType: 'STRING' });
    } else if (typeof rawValue === 'number' && Number.isFinite(rawValue)) {
      prepared.push({ key, value: String(rawValue), valueType: 'NUMBER' });
    } else if (typeof rawValue === 'boolean') {
      prepared.push({
        key,
        value: rawValue ? 'true' : 'false',
        valueType: 'BOOLEAN',
      });
    } else if (rawValue !== null && typeof rawValue === 'object') {
      prepared.push({
        key,
        value: JSON.stringify(rawValue),
        valueType: 'JSON',
      });
    } else {
      throw new AppError(
        400,
        'INVALID_INPUT',
        `Unsupported value for setting "${key}".`,
      );
    }
  }

  const upsert = db.prepare(
    `INSERT INTO settings (key, value, value_type)
     VALUES (?, ?, ?)
     ON CONFLICT (key) DO UPDATE SET
       value = excluded.value,
       value_type = excluded.value_type,
       updated_at = (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`,
  );

  const tx = db.transaction(() => {
    for (const item of prepared) {
      upsert.run(item.key, item.value, item.valueType);
    }
  });
  tx();

  return getAllSettings(db);
}
