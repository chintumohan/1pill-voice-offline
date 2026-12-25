import React, { useCallback, useEffect, useRef, useState } from 'react';
import type {
  SpeakerFeedbackMode,
  VoiceCommandResponse,
  VoiceDeviceDto,
  VoiceStatusResponse,
  WhisperModelSize,
} from '@1pill/shared';
import { ApiError, apiClient } from '../api/client';

interface VoiceSettingsPageProps {
  onUnauthorized: () => void;
  onVoiceSettingsUpdated?: (status?: VoiceStatusResponse) => void;
  onVoiceCommandExecuted?: (res: VoiceCommandResponse) => Promise<void> | void;
}

const SPEAKER_MODE_OPTIONS: ReadonlyArray<{
  value: SpeakerFeedbackMode;
  label: string;
  description: string;
  testId: string;
}> = [
  {
    value: 'VOICE_CHIME',
    label: 'Voice + Chime',
    description: 'Duck music, play chime, and speak confirmations + totals.',
    testId: 'speaker-mode-voice-chime',
  },
  {
    value: 'CHIME_ONLY',
    label: 'Chime Only',
    description: 'Duck music and play chime without speaking aloud.',
    testId: 'speaker-mode-chime-only',
  },
  {
    value: 'MUTE_TOTALS',
    label: 'Mute Totals',
    description: 'Speak item confirmations, but mute rupee bill totals.',
    testId: 'speaker-mode-mute-totals',
  },
];

const WHISPER_MODELS: ReadonlyArray<{ value: WhisperModelSize; label: string }> = [
  { value: 'base', label: 'base (Fastest · CPU int8)' },
  { value: 'small', label: 'small (Default · Balanced CPU int8)' },
  { value: 'medium', label: 'medium (Higher accuracy · CPU int8)' },
  { value: 'large-v3-turbo', label: 'large-v3-turbo (Maximum accuracy · CPU int8)' },
];

function normalizeSpeakerMode(value: unknown): SpeakerFeedbackMode {
  if (
    value === 'VOICE_CHIME' ||
    value === 'CHIME_ONLY' ||
    value === 'MUTE_TOTALS'
  ) {
    return value;
  }
  return 'VOICE_CHIME';
}

function normalizeWhisperModel(value: unknown): WhisperModelSize {
  if (
    value === 'base' ||
    value === 'small' ||
    value === 'medium' ||
    value === 'large-v3-turbo'
  ) {
    return value;
  }
  return 'small';
}

export const VoiceSettingsPage: React.FC<VoiceSettingsPageProps> = ({
  onUnauthorized,
  onVoiceSettingsUpdated,
  onVoiceCommandExecuted,
}) => {
  const [speakerMode, setSpeakerMode] = useState<SpeakerFeedbackMode>('VOICE_CHIME');
  const [whisperModel, setWhisperModel] = useState<WhisperModelSize>('small');
  const [microphoneDevice, setMicrophoneDevice] = useState<string>('default');
  const [devices, setDevices] = useState<VoiceDeviceDto[]>([
    { id: 'default', name: 'System Default', isDefault: true },
  ]);
  const [workerAvailable, setWorkerAvailable] = useState<boolean>(false);
  const [vocabCount, setVocabCount] = useState<number>(0);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [isSaving, setIsSaving] = useState<boolean>(false);
  const [isTestingDucking, setIsTestingDucking] = useState<boolean>(false);
  const [isDownloadingModel, setIsDownloadingModel] = useState<boolean>(false);
  const [modelDownloaded, setModelDownloaded] = useState<boolean | null>(null);
  const [statusMessage, setStatusMessage] = useState<string>('Loading voice settings from SQLite...');
  const [statusTone, setStatusTone] = useState<'info' | 'success' | 'error'>('info');

  const [commandInput, setCommandInput] = useState<string>('');
  const [isSendingCommand, setIsSendingCommand] = useState<boolean>(false);
  const [commandFeedback, setCommandFeedback] = useState<string | null>(null);
  const [commandTone, setCommandTone] = useState<'info' | 'success' | 'error'>('info');

  const onUnauthorizedRef = useRef(onUnauthorized);
  onUnauthorizedRef.current = onUnauthorized;
  const onVoiceSettingsUpdatedRef = useRef(onVoiceSettingsUpdated);
  onVoiceSettingsUpdatedRef.current = onVoiceSettingsUpdated;
  const onVoiceCommandExecutedRef = useRef(onVoiceCommandExecuted);
  onVoiceCommandExecutedRef.current = onVoiceCommandExecuted;

  const loadSettingsAndDevices = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const [settingsRes, devicesRes, statusRes] = await Promise.all([
          apiClient.getSettings(signal),
          apiClient.getVoiceDevices(signal),
          apiClient.getVoiceStatus(signal),
        ]);
        if (signal?.aborted) return;

        const settings = settingsRes.settings ?? {};
        const nextMode = normalizeSpeakerMode(settings.voice_speaker_mode);
        const nextModel = normalizeWhisperModel(settings.voice_whisper_model);
        const nextMic =
          typeof settings.voice_microphone_device === 'string' &&
          settings.voice_microphone_device.trim()
            ? settings.voice_microphone_device.trim()
            : 'default';

        setSpeakerMode(nextMode);
        setWhisperModel(nextModel);
        setMicrophoneDevice(nextMic);

        const rawDevices = Array.isArray(devicesRes.devices) ? devicesRes.devices : [];
        const hasDefault = rawDevices.some((d) => d.id === 'default');
        const mergedDevices: VoiceDeviceDto[] = hasDefault
          ? rawDevices
          : [{ id: 'default', name: 'System Default', isDefault: true }, ...rawDevices];
        if (!mergedDevices.some((d) => d.id === nextMic)) {
          mergedDevices.push({ id: nextMic, name: nextMic, isDefault: false });
        }
        setDevices(mergedDevices);

        setWorkerAvailable(statusRes.workerAvailable);
        setVocabCount(statusRes.vocabCount);
        apiClient
          .getVoiceModelStatus(nextModel, signal)
          .then((ms) => {
            if (!signal?.aborted) {
              setModelDownloaded(ms.workerAvailable ? ms.downloaded : null);
            }
          })
          .catch(() => {
            if (!signal?.aborted) setModelDownloaded(null);
          });
        setStatusTone('info');
        setStatusMessage(
          statusRes.workerAvailable
            ? `Voice worker online · ${statusRes.vocabCount} vocab terms loaded · Settings persisted in SQLite.`
            : `Voice worker offline (running in SQLite settings mode · ${statusRes.vocabCount} vocab terms ready).`,
        );
        setIsLoading(false);
        onVoiceSettingsUpdatedRef.current?.(statusRes);
      } catch (err) {
        if (signal?.aborted) return;
        if (err instanceof ApiError && err.status === 401) {
          onUnauthorizedRef.current();
          return;
        }
        setStatusTone('error');
        setStatusMessage(
          err instanceof Error ? err.message : 'Failed to load voice settings.',
        );
        setIsLoading(false);
      }
    },
    [],
  );

  useEffect(() => {
    const controller = new AbortController();
    void loadSettingsAndDevices(controller.signal);
    return () => controller.abort();
  }, [loadSettingsAndDevices]);

  const persistPatch = async (
    patch: Record<string, unknown>,
    successLabel: string,
  ): Promise<boolean> => {
    setIsSaving(true);
    setStatusTone('info');
    setStatusMessage('Saving setting to SQLite...');
    try {
      await apiClient.updateSettings(patch);
      const latestStatus = await apiClient.getVoiceStatus().catch(() => undefined);
      if (latestStatus) {
        setWorkerAvailable(latestStatus.workerAvailable);
        setVocabCount(latestStatus.vocabCount);
        onVoiceSettingsUpdatedRef.current?.(latestStatus);
      }
      setStatusTone('success');
      setStatusMessage(successLabel);
      return true;
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onUnauthorizedRef.current();
        return false;
      }
      setStatusTone('error');
      setStatusMessage(
        err instanceof Error ? err.message : 'Failed to save voice setting.',
      );
      return false;
    } finally {
      setIsSaving(false);
    }
  };

  const handleSpeakerModeChange = async (mode: SpeakerFeedbackMode) => {
    if (isSaving) return;
    const prev = speakerMode;
    setSpeakerMode(mode);
    if (
      !(await persistPatch(
        { voice_speaker_mode: mode },
        `Saved speaker feedback mode: ${mode} (persisted in SQLite).`,
      ))
    ) {
      setSpeakerMode(prev);
    }
  };

  const handleModelChange = async (e: React.ChangeEvent<HTMLSelectElement>) => {
    if (isSaving) return;
    const prev = whisperModel;
    const nextModel = normalizeWhisperModel(e.target.value);
    setWhisperModel(nextModel);
    if (
      !(await persistPatch(
        { voice_whisper_model: nextModel },
        `Saved Whisper model: ${nextModel} (persisted in SQLite).`,
      ))
    ) {
      setWhisperModel(prev);
    }
  };

  const handleMicrophoneChange = async (e: React.ChangeEvent<HTMLSelectElement>) => {
    if (isSaving) return;
    const prev = microphoneDevice;
    const nextMic = e.target.value || 'default';
    setMicrophoneDevice(nextMic);
    if (
      !(await persistPatch(
        { voice_microphone_device: nextMic },
        `Saved microphone device: ${nextMic} (persisted in SQLite).`,
      ))
    ) {
      setMicrophoneDevice(prev);
    }
  };

  const handleTestSpeakerDucking = async () => {
    if (isTestingDucking) return;
    setIsTestingDucking(true);
    setStatusTone('info');
    setStatusMessage('Testing Windows speaker ducking...');
    try {
      const res = await apiClient.testSpeakerDucking(
        'OnePill speaker ducking test complete',
      );
      setWorkerAvailable(res.workerAvailable);
      if (!res.workerAvailable) {
        setStatusTone('info');
        setStatusMessage(
          `Voice worker offline — ${res.fallbackReason || 'speaker ducking unavailable until Python worker starts'}.`,
        );
      } else if (res.ok) {
        setStatusTone('success');
        const detail = res.fallbackReason
          ? ` (${res.fallbackReason})`
          : ` (ducked ${res.duckedSessions} session(s), restored: ${res.restored ? 'yes' : 'no'})`;
        setStatusMessage(`Speaker ducking test passed${detail}.`);
      } else {
        setStatusTone('error');
        setStatusMessage(
          res.fallbackReason || 'Speaker ducking test did not complete.',
        );
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onUnauthorizedRef.current();
        return;
      }
      setStatusTone('error');
      setStatusMessage(
        err instanceof Error ? err.message : 'Speaker ducking test failed.',
      );
    } finally {
      setIsTestingDucking(false);
    }
  };

  const handleDownloadVoicePack = async () => {
    if (isDownloadingModel) return;
    setIsDownloadingModel(true);
    setStatusTone('info');
    setStatusMessage(`Downloading offline Whisper "${whisperModel}" pack into local app data...`);
    try {
      const res = await apiClient.downloadVoiceModel(whisperModel);
      if (res.ok && res.downloaded) {
        setModelDownloaded(true);
        setStatusTone('success');
        setStatusMessage(res.message);
      } else {
        setStatusTone('info');
        setStatusMessage(res.message);
      }
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onUnauthorizedRef.current();
        return;
      }
      setStatusTone('error');
      setStatusMessage(
        err instanceof Error ? err.message : 'Failed to download offline voice pack.',
      );
    } finally {
      setIsDownloadingModel(false);
    }
  };

  const handleSendVoiceCommand = async (e: React.FormEvent) => {
    e.preventDefault();
    const transcript = commandInput.trim();
    if (!transcript || isSendingCommand) return;
    setIsSendingCommand(true);
    setCommandFeedback(null);
    try {
      const res = await apiClient.sendVoiceCommand(transcript);
      const isOk = res.status === 'EXECUTED';
      setCommandTone(isOk ? 'success' : 'info');
      setCommandFeedback(`[${res.intent} · ${res.status}] ${res.spokenFeedback}`);
      await onVoiceCommandExecutedRef.current?.(res);
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onUnauthorizedRef.current();
        return;
      }
      setCommandTone('error');
      setCommandFeedback(
        err instanceof Error ? err.message : 'Voice command failed.',
      );
    } finally {
      setIsSendingCommand(false);
    }
  };

  return (
    <div className="import-shell voice-settings-shell" data-testid="voice-settings-page">
      <section className="import-card">
        <div className="import-card-header">
          <div>
            <h2>Voice &amp; Speaker Settings</h2>
            <p className="import-subtitle">
              100% offline speech recognition &amp; Windows speaker ducking. All preferences persist in local SQLite.
            </p>
          </div>
          <span className={`header-badge ${workerAvailable ? 'header-badge--connected' : 'header-badge--checking'}`}>
            {workerAvailable ? 'Worker: Online' : 'Worker: Offline'} · {vocabCount} vocab terms
          </span>
        </div>

        <div
          className={`import-alert import-alert--${statusTone}`}
          data-testid="voice-settings-status"
          role={statusTone === 'error' ? 'alert' : 'status'}
          aria-live="polite"
        >
          {statusMessage}
        </div>

        <div className="voice-settings-grid">
          <div className="voice-setting-block voice-setting-block--wide">
            <label className="field-label">Speaker Feedback Mode</label>
            <div
              className="speaker-mode-group"
              role="group"
              aria-label="Speaker feedback mode"
            >
              {SPEAKER_MODE_OPTIONS.map((opt) => {
                const isSelected = speakerMode === opt.value;
                return (
                  <button
                    key={opt.value}
                    type="button"
                    className={`speaker-mode-btn ${isSelected ? 'speaker-mode-btn--active' : ''}`}
                    data-testid={opt.testId}
                    aria-pressed={isSelected}
                    disabled={isLoading || isSaving}
                    onClick={() => void handleSpeakerModeChange(opt.value)}
                  >
                    <span className="speaker-mode-label">{opt.label}</span>
                    <span className="speaker-mode-desc">{opt.description}</span>
                  </button>
                );
              })}
            </div>
          </div>

          <div className="voice-setting-block">
            <label className="field-label" htmlFor="whisper-model-select">
              Whisper Offline Model (CPU int8)
            </label>
            <select
              id="whisper-model-select"
              className="text-input"
              data-testid="whisper-model-select"
              value={whisperModel}
              disabled={isLoading || isSaving}
              onChange={(e) => void handleModelChange(e)}
            >
              {WHISPER_MODELS.map((m) => (
                <option key={m.value} value={m.value}>
                  {m.label}
                </option>
              ))}
            </select>
          </div>

          <div className="voice-setting-block">
            <label className="field-label" htmlFor="microphone-select">
              Microphone Input Device
            </label>
            <select
              id="microphone-select"
              className="text-input"
              data-testid="microphone-select"
              value={microphoneDevice}
              disabled={isLoading || isSaving}
              onChange={(e) => void handleMicrophoneChange(e)}
            >
              {devices.map((dev) => (
                <option key={dev.id} value={dev.id}>
                  {dev.name}
                  {dev.isDefault ? ' (Default)' : ''}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="voice-settings-actions">
          <button
            type="button"
            className="btn btn--secondary"
            data-testid="test-speaker-ducking-btn"
            disabled={isTestingDucking}
            onClick={() => void handleTestSpeakerDucking()}
          >
            {isTestingDucking ? 'Testing Ducking...' : 'Test Speaker Ducking'}
          </button>

          <button
            type="button"
            className="btn btn--primary"
            data-testid="download-voice-pack-btn"
            disabled={isDownloadingModel}
            onClick={() => void handleDownloadVoicePack()}
          >
            {isDownloadingModel
              ? `Downloading ${whisperModel}...`
              : modelDownloaded
                ? `Voice Pack Ready (${whisperModel})`
                : `Download Offline Voice Pack (${whisperModel})`}
          </button>
        </div>
      </section>

      <section className="import-card">
        <div className="import-section-top">
          <div>
            <h3>Offline Voice Command Simulator</h3>
            <p className="import-subtitle">
              Test billing commands locally without a microphone (e.g. &ldquo;bill add 1 strip dolo 650&rdquo;, &ldquo;hold bill&rdquo;, &ldquo;cash bill&rdquo;).
            </p>
          </div>
        </div>

        <form className="voice-command-form" onSubmit={(e) => void handleSendVoiceCommand(e)}>
          <input
            type="text"
            className="text-input"
            data-testid="voice-command-input"
            aria-label="Voice command transcript"
            placeholder="Type a voice command (e.g. bill add 2 tablets pan d)..."
            value={commandInput}
            onChange={(e) => setCommandInput(e.target.value)}
          />
          <button
            type="submit"
            className="btn btn--primary"
            data-testid="voice-command-submit-btn"
            disabled={isSendingCommand || !commandInput.trim()}
          >
            {isSendingCommand ? 'Running...' : 'Run Voice Command'}
          </button>
        </form>

        {commandFeedback && (
          <div
            className={`import-alert import-alert--${commandTone}`}
            data-testid="voice-command-feedback"
            role="status"
          >
            {commandFeedback}
          </div>
        )}
      </section>
    </div>
  );
};
