import React, { useCallback, useEffect, useRef, useState } from 'react';
import type {
  BillItemDto,
  BillWithItemsDto,
  MedicineWithStockDto,
  UnitType,
  UserDto,
  VoiceCommandResponse,
  VoiceStatusResponse,
  VoiceWorkerState,
} from '@1pill/shared';
import { ApiError, apiClient } from '../api/client';
import { DraftBillPanel, type DraftSaveStatus } from './DraftBillPanel';
import { HeldBillsPanel } from './HeldBillsPanel';
import { ImportStockPage } from './ImportStockPage';
import { MedicineSearchPanel } from './MedicineSearchPanel';
import { VoiceSettingsPage } from './VoiceSettingsPage';

interface PosScreenProps {
  user: UserDto;
  onLogout: () => Promise<void>;
  onUnauthorized: () => void;
}

type DbStatus = 'checking' | 'connected' | 'offline';
type ActiveTab = 'pos' | 'import' | 'voice-settings';

const DEFAULT_VOICE_STATUS: VoiceStatusResponse = {
  workerAvailable: false,
  state: 'idle',
  model: 'small',
  speakerMode: 'VOICE_CHIME',
  microphoneDevice: 'default',
  vocabCount: 0,
  micAvailable: false,
  lastError: null,
};

function formatVoiceBadgeLabel(state: VoiceWorkerState): string {
  switch (state) {
    case 'listening':
      return 'Voice: Listening';
    case 'processing':
      return 'Voice: Processing';
    case 'speaking':
      return 'Voice: Speaking';
    default:
      return 'Voice: Idle';
  }
}

export const PosScreen: React.FC<PosScreenProps> = ({
  user,
  onLogout,
  onUnauthorized,
}) => {
  const [dbStatus, setDbStatus] = useState<DbStatus>('checking');
  const [draftBill, setDraftBill] = useState<BillWithItemsDto | null>(null);
  const [heldBills, setHeldBills] = useState<BillWithItemsDto[]>([]);
  const [isDraftLoading, setIsDraftLoading] = useState(true);
  const [isHeldLoading, setIsHeldLoading] = useState(true);
  const [isMutating, setIsMutating] = useState(false);
  const [saveStatus, setSaveStatus] = useState<DraftSaveStatus>('saved');
  const [errorBanner, setErrorBanner] = useState<string | null>(null);
  const [searchRefreshTrigger, setSearchRefreshTrigger] = useState(0);
  const [isLoggingOut, setIsLoggingOut] = useState(false);
  const [activeTab, setActiveTab] = useState<ActiveTab>('pos');

  const [voiceStatus, setVoiceStatus] = useState<VoiceStatusResponse>(DEFAULT_VOICE_STATUS);
  const [replacingItem, setReplacingItem] = useState<BillItemDto | null>(null);
  const [aliasLearnedBanner, setAliasLearnedBanner] = useState<string | null>(null);

  const mutationQueueRef = useRef<Promise<unknown>>(Promise.resolve());
  const isMutatingRef = useRef(false);
  const prevVoiceStateRef = useRef<VoiceWorkerState>('idle');
  const lastCommandSeqRef = useRef<number>(0);

  const probeHealth = useCallback(async (signal?: AbortSignal) => {
    try {
      const res = await apiClient.getHealth(signal);
      if (!signal?.aborted) {
        setDbStatus(res.ok ? 'connected' : 'offline');
      }
    } catch {
      if (!signal?.aborted) {
        setDbStatus('offline');
      }
    }
  }, []);

  const refreshDraftAndHeld = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const [draftRes, heldRes] = await Promise.all([
          apiClient.getDraftBill(signal),
          apiClient.listBills('HELD', 50, signal),
        ]);
        if (!signal?.aborted) {
          setDraftBill(draftRes.draft);
          setHeldBills(heldRes.bills);
          setSearchRefreshTrigger((n) => n + 1);
        }
      } catch (err) {
        if (signal?.aborted) return;
        if (err instanceof ApiError && err.status === 401) {
          onUnauthorized();
        }
      }
    },
    [onUnauthorized],
  );

  const refreshHeldBills = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const res = await apiClient.listBills('HELD', 50, signal);
        if (!signal?.aborted) {
          setHeldBills(res.bills);
          setIsHeldLoading(false);
        }
      } catch (err) {
        if (signal?.aborted) return;
        if (err instanceof ApiError && err.status === 401) {
          onUnauthorized();
          return;
        }
        setIsHeldLoading(false);
      }
    },
    [onUnauthorized],
  );

  const probeVoiceStatus = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const nextStatus = await apiClient.getVoiceStatus(signal);
        if (signal?.aborted) return;
        const prevState = prevVoiceStateRef.current;
        prevVoiceStateRef.current = nextStatus.state;
        setVoiceStatus(nextStatus);

        let shouldRefresh =
          (prevState === 'processing' || prevState === 'speaking') &&
          (nextStatus.state === 'listening' || nextStatus.state === 'idle');

        if (
          typeof nextStatus.lastCommandSeq === 'number' &&
          nextStatus.lastCommandSeq > lastCommandSeqRef.current
        ) {
          lastCommandSeqRef.current = nextStatus.lastCommandSeq;
          shouldRefresh = true;
        }

        if (shouldRefresh) {
          void refreshDraftAndHeld(signal);
        }
      } catch (err) {
        if (signal?.aborted) return;
        if (err instanceof ApiError && err.status === 401) {
          onUnauthorized();
        }
      }
    },
    [onUnauthorized, refreshDraftAndHeld],
  );

  useEffect(() => {
    const controller = new AbortController();

    const loadInitialState = async () => {
      const healthPromise = probeHealth(controller.signal);

      const draftPromise = apiClient
        .getDraftBill(controller.signal)
        .then((res) => {
          if (!controller.signal.aborted) {
            setDraftBill(res.draft);
            setSaveStatus('saved');
            setIsDraftLoading(false);
          }
        })
        .catch((err) => {
          if (controller.signal.aborted) return;
          if (err instanceof ApiError && err.status === 401) {
            onUnauthorized();
            return;
          }
          setErrorBanner(
            err instanceof Error ? err.message : 'Failed to restore active draft bill.',
          );
          setSaveStatus('error');
          setIsDraftLoading(false);
        });

      const heldPromise = refreshHeldBills(controller.signal);
      const voicePromise = probeVoiceStatus(controller.signal);

      await Promise.all([healthPromise, draftPromise, heldPromise, voicePromise]);
    };

    void loadInitialState();

    const unsubscribeApiStatus = window.desktopBridge?.onApiStatusChange?.((payload) => {
      if (payload.status === 'offline') {
        setDbStatus('offline');
      } else {
        void probeHealth(controller.signal);
      }
    });

    const unsubscribeVoiceStatus = window.desktopBridge?.onVoiceStatusChange?.(() => {
      void probeVoiceStatus(controller.signal);
    });

    const healthIntervalId = window.setInterval(() => {
      void probeHealth(controller.signal);
    }, 2500);

    const voiceIntervalId = window.setInterval(() => {
      void probeVoiceStatus(controller.signal);
    }, 5000);

    return () => {
      controller.abort();
      window.clearInterval(healthIntervalId);
      window.clearInterval(voiceIntervalId);
      unsubscribeApiStatus?.();
      unsubscribeVoiceStatus?.();
    };
  }, [onUnauthorized, probeHealth, probeVoiceStatus, refreshHeldBills]);

  const runSerializedMutation = useCallback(
    async <T,>(task: () => Promise<T>): Promise<{ ok: true; value: T } | { ok: false }> => {
      if (isMutatingRef.current) {
        return { ok: false };
      }
      isMutatingRef.current = true;
      setIsMutating(true);
      setSaveStatus('saving');
      setErrorBanner(null);

      const next = mutationQueueRef.current.then(async () => {
        try {
          const value = await task();
          setSaveStatus('saved');
          setDbStatus('connected');
          setSearchRefreshTrigger((n) => n + 1);
          return { ok: true as const, value };
        } catch (err) {
          if (err instanceof ApiError && err.status === 401) {
            onUnauthorized();
            return { ok: false as const };
          }
          if (!(err instanceof ApiError)) {
            void probeHealth();
          }
          const message =
            err instanceof ApiError
              ? err.message
              : err instanceof Error
                ? err.message
                : 'Draft bill update failed.';
          setErrorBanner(message);
          setSaveStatus('error');
          return { ok: false as const };
        } finally {
          isMutatingRef.current = false;
          setIsMutating(false);
        }
      });

      mutationQueueRef.current = next.then(
        () => undefined,
        () => undefined,
      );

      return next;
    },
    [onUnauthorized, probeHealth],
  );

  const handleAddMedicine = useCallback(
    async (medicineId: number, qty: number, unitType: UnitType) => {
      const result = await runSerializedMutation(() =>
        apiClient.addDraftItem({ medicineId, qty, unitType }),
      );
      if (result.ok) {
        setDraftBill(result.value.draft);
      }
    },
    [runSerializedMutation],
  );

  const handleUpdateItem = useCallback(
    async (itemId: number, payload: { qty?: number; unitType?: UnitType }): Promise<boolean> => {
      const result = await runSerializedMutation(() =>
        apiClient.updateDraftItem(itemId, payload),
      );
      if (result.ok) {
        setDraftBill(result.value.draft);
        return true;
      }
      return false;
    },
    [runSerializedMutation],
  );

  const handleRemoveItem = useCallback(
    async (itemId: number) => {
      const result = await runSerializedMutation(() =>
        apiClient.removeDraftItem(itemId),
      );
      if (result.ok) {
        setDraftBill(result.value.draft);
        if (replacingItem?.id === itemId) {
          setReplacingItem(null);
        }
      }
    },
    [replacingItem?.id, runSerializedMutation],
  );

  const handleClearDraft = useCallback(async () => {
    const result = await runSerializedMutation(() => apiClient.clearDraftBill());
    if (result.ok) {
      setDraftBill(result.value.draft);
      setReplacingItem(null);
      await refreshHeldBills();
    }
  }, [refreshHeldBills, runSerializedMutation]);

  const handleHoldBill = useCallback(async () => {
    const result = await runSerializedMutation(() => apiClient.holdDraftBill());
    if (result.ok) {
      setDraftBill(null);
      setReplacingItem(null);
      await refreshHeldBills();
    }
  }, [refreshHeldBills, runSerializedMutation]);

  const handleResumeHeldBill = useCallback(
    async (billId: number) => {
      const result = await runSerializedMutation(() => apiClient.resumeHeldBill(billId));
      if (result.ok) {
        setDraftBill(result.value.draft);
        setReplacingItem(null);
        await refreshHeldBills();
      }
    },
    [refreshHeldBills, runSerializedMutation],
  );

  const handleStartReplaceItem = useCallback((item: BillItemDto) => {
    setReplacingItem(item);
    setAliasLearnedBanner(null);
    setErrorBanner(null);
  }, []);

  const handleReplaceMedicine = useCallback(
    async (item: BillItemDto, replacementMed: MedicineWithStockDto) => {
      const spoken = item.spokenText?.trim() || item.medicineName;
      const result = await runSerializedMutation(async () => {
        try {
          let nextDraft: BillWithItemsDto | null;
          if (replacementMed.id === item.medicineId) {
            await apiClient.learnVoiceAlias({
              spokenText: spoken,
              medicineId: replacementMed.id,
              defaultUnitType: item.unitType,
            });
            const current = await apiClient.getDraftBill();
            nextDraft = current.draft;
          } else {
            await apiClient.addDraftItem({
              medicineId: replacementMed.id,
              qty: item.requestedQty,
              unitType: item.unitType,
            });
            const removed = await apiClient.removeDraftItem(item.id);
            await apiClient.learnVoiceAlias({
              spokenText: spoken,
              medicineId: replacementMed.id,
              defaultUnitType: item.unitType,
            });
            nextDraft = removed.draft;
          }
          return nextDraft;
        } catch (err) {
          await refreshDraftAndHeld();
          throw err;
        }
      });
      if (result.ok) {
        setDraftBill(result.value);
        setReplacingItem(null);
        setAliasLearnedBanner(`Learned: "${spoken}" → ${replacementMed.name}`);
      }
    },
    [refreshDraftAndHeld, runSerializedMutation],
  );

  const handleVoiceBadgeClick = useCallback(async () => {
    if (!voiceStatus.workerAvailable) {
      setActiveTab('voice-settings');
      return;
    }
    try {
      const nextActive = voiceStatus.state !== 'listening';
      const res = await apiClient.setVoiceListening(nextActive);
      prevVoiceStateRef.current = res.state;
      setVoiceStatus((prev) => ({
        ...prev,
        workerAvailable: res.workerAvailable,
        state: res.state,
      }));
    } catch (err) {
      if (err instanceof ApiError && err.status === 401) {
        onUnauthorized();
        return;
      }
      setErrorBanner(
        err instanceof Error ? err.message : 'Failed to toggle voice listener.',
      );
    }
  }, [onUnauthorized, voiceStatus.state, voiceStatus.workerAvailable]);

  const handleVoiceCommandExecuted = useCallback(
    async (res: VoiceCommandResponse) => {
      if (res.draft !== undefined) {
        setDraftBill(res.draft);
      } else {
        await refreshDraftAndHeld();
      }
      await refreshHeldBills();
      setSearchRefreshTrigger((n) => n + 1);
    },
    [refreshDraftAndHeld, refreshHeldBills],
  );

  const handleVoiceSettingsUpdated = useCallback(
    (nextStatus?: VoiceStatusResponse) => {
      if (nextStatus) {
        prevVoiceStateRef.current = nextStatus.state;
        setVoiceStatus(nextStatus);
      }
    },
    [],
  );

  const handleDismissError = useCallback(() => {
    setErrorBanner(null);
    setSaveStatus((prev) => (prev === 'error' ? 'saved' : prev));
  }, []);

  const handleLogoutClick = async () => {
    if (isLoggingOut) return;
    setIsLoggingOut(true);
    try {
      await onLogout();
    } finally {
      setIsLoggingOut(false);
    }
  };

  const dbBadgeLabel =
    dbStatus === 'connected'
      ? 'SQLite: Connected'
      : dbStatus === 'checking'
        ? 'SQLite: Checking...'
        : 'SQLite: Offline';

  const isElectron = Boolean(window.desktopBridge?.isElectron);

  return (
    <div className="pos-shell" data-testid="pos-screen">
      <header className="pos-header" data-testid="pos-header">
        <div className="pos-brand">
          <span className="pos-logo" aria-hidden="true">
            1P
          </span>
          <div>
            <h1 className="pos-title">1Pill POS</h1>
            <p className="pos-subtitle">
              {isElectron ? 'Windows Desktop · Offline Mode' : 'Local Offline Mode'}
            </p>
          </div>
        </div>

        <nav className="pos-nav" aria-label="Main navigation">
          <button
            type="button"
            className={`btn ${activeTab === 'pos' ? 'btn--primary' : 'btn--outline'}`}
            data-testid="nav-pos-tab"
            onClick={() => setActiveTab('pos')}
          >
            POS Billing
          </button>
          <button
            type="button"
            className={`btn ${activeTab === 'import' ? 'btn--primary' : 'btn--outline'}`}
            data-testid="nav-import-tab"
            onClick={() => setActiveTab('import')}
          >
            Import Stock
          </button>
          <button
            type="button"
            className={`btn ${activeTab === 'voice-settings' ? 'btn--primary' : 'btn--outline'}`}
            data-testid="nav-voice-settings-tab"
            onClick={() => setActiveTab('voice-settings')}
          >
            Voice &amp; Speaker
          </button>
        </nav>

        <div className="pos-header-controls">
          <button
            type="button"
            className={`header-badge voice-status-badge voice-status-badge--${voiceStatus.state}`}
            data-testid="voice-status-badge"
            data-voice-state={voiceStatus.state}
            data-worker-available={voiceStatus.workerAvailable ? 'true' : 'false'}
            aria-live="polite"
            title={
              voiceStatus.workerAvailable
                ? 'Click to toggle voice listening'
                : 'Voice worker offline — click to open Voice & Speaker Settings'
            }
            onClick={() => void handleVoiceBadgeClick()}
          >
            <span
              className={`voice-status-dot ${voiceStatus.workerAvailable ? 'voice-status-dot--online' : ''}`}
              aria-hidden="true"
            />
            {formatVoiceBadgeLabel(voiceStatus.state)}
          </button>

          <span
            className={`header-badge header-badge--${dbStatus}`}
            data-testid="db-status-badge"
          >
            {dbBadgeLabel}
          </span>

          <span className="header-badge header-badge--user" data-testid="current-user-badge">
            {user.username} ({user.role})
          </span>

          <button
            type="button"
            className="btn btn--outline logout-btn"
            data-testid="logout-button"
            disabled={isLoggingOut}
            onClick={() => void handleLogoutClick()}
          >
            {isLoggingOut ? 'Locking...' : 'Lock / Logout'}
          </button>
        </div>
      </header>

      {activeTab === 'import' ? (
        <main className="pos-import-main">
          <ImportStockPage
            onUnauthorized={onUnauthorized}
            onImportSuccess={() => setSearchRefreshTrigger((n) => n + 1)}
          />
        </main>
      ) : activeTab === 'voice-settings' ? (
        <main className="pos-import-main">
          <VoiceSettingsPage
            onUnauthorized={onUnauthorized}
            onVoiceSettingsUpdated={handleVoiceSettingsUpdated}
            onVoiceCommandExecuted={handleVoiceCommandExecuted}
          />
        </main>
      ) : (
        <div className="pos-main-area">
          {replacingItem && (
            <div
              className="replace-mode-banner"
              data-testid="replace-mode-banner"
              role="status"
            >
              <span>
                Replace mode: Select the correct medicine in the catalog for voice phrase{' '}
                <strong>&ldquo;{replacingItem.spokenText || replacingItem.medicineName}&rdquo;</strong>{' '}
                (replacing {replacingItem.medicineName}, {replacingItem.requestedQty}{' '}
                {replacingItem.unitType}).
              </span>
              <button
                type="button"
                className="btn btn--secondary btn--xs"
                data-testid="cancel-replace-btn"
                onClick={() => setReplacingItem(null)}
              >
                Cancel
              </button>
            </div>
          )}

          {aliasLearnedBanner && (
            <div
              className="voice-alias-learned-banner"
              data-testid="voice-alias-learned-banner"
              role="status"
            >
              <span>{aliasLearnedBanner}</span>
              <button
                type="button"
                className="btn btn--ghost btn--xs"
                onClick={() => setAliasLearnedBanner(null)}
              >
                Dismiss
              </button>
            </div>
          )}

          <main className="pos-workspace">
            <MedicineSearchPanel
              refreshTrigger={searchRefreshTrigger}
              isMutating={isMutating}
              replacingItem={replacingItem}
              onAddMedicine={handleAddMedicine}
              onReplaceMedicine={handleReplaceMedicine}
              onError={(msg) => setErrorBanner(msg)}
              onUnauthorized={onUnauthorized}
            />

            <div className="pos-bill-column">
              <DraftBillPanel
                bill={draftBill}
                isLoading={isDraftLoading}
                isMutating={isMutating}
                saveStatus={saveStatus}
                errorMessage={errorBanner}
                replacingItemId={replacingItem?.id ?? null}
                onDismissError={handleDismissError}
                onUpdateItem={handleUpdateItem}
                onRemoveItem={handleRemoveItem}
                onStartReplaceItem={handleStartReplaceItem}
                onHoldBill={handleHoldBill}
                onClearDraft={handleClearDraft}
              />

              <HeldBillsPanel
                heldBills={heldBills}
                isLoading={isHeldLoading}
                isMutating={isMutating}
                onResumeBill={handleResumeHeldBill}
              />
            </div>
          </main>
        </div>
      )}
    </div>
  );
};
