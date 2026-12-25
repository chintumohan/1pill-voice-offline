# Project: 1pill-voice-offline (Milestones 1–3)

Offline-first Windows pharmacy billing desktop application built from scratch (`apps/desktop` Electron + `apps/web` React 18/Vite + `apps/api` Express/`better-sqlite3` + `packages/shared` + optional `services/voice-worker` Python FastAPI). Runs 100% locally on Windows without MongoDB, Clerk, Docker, or any cloud services.

---

## Architecture

```text
+-------------------------------------------------------------------+
| Electron Main Process (apps/desktop, Electron 29.4.6)             |
| - Acquires/passes PORT=0, HOST=127.0.0.1, ONEPILL_DATA_DIR        |
| - Pre-reserves localhost port for voice-worker if .venv present   |
| - Spawns system node.exe (ONEPILL_NODE_PATH) -> apps/api/dist     |
| - Spawns Python voice-worker non-blocking (if .venv present)      |
| - Polls GET /api/health, opens hardened BrowserWindow             |
| - Sends IPC/HTTP shutdown + taskkill /PID <pid> /T /F on quit     |
+------------------+----------------------------------+-------------+
                   | http://127.0.0.1:<api_port>/     | (optional)
                   v                                  | http://127.0.0.1:<voice_port>/
+--------------------------------------------------+  v
| Local API + Static UI Server (apps/api)          | +-------------------------------------+
| - Serves built apps/web/dist at / (same-origin)  | | Python Voice Worker (FastAPI)       |
| - /api/* REST (auth, medicines, bills, settings, | | - faster-whisper (int8 CPU offline) |
|   stock-import, voice)                           | | - medicine_vocab.txt hot-reload     |
| - Owns better-sqlite3@13.2.0 (WAL, FK=ON)        | | - Wake-word gate ("bill" / "add")   |
| - Imports shared math/FEFO/import/voice helpers  | | - pycaw ducking + pyttsx3 + 200ms   |
+--------------------------------------------------+ |   half-duplex mic echo gate         |
                                                     +-------------------------------------+
```

### Critical Windows Runtime & ABI Constraints (Empirically Verified)
1. **Node & Package Manager**: Host runs Windows x64, Node `v26.15.0` (ABI 147), `npm 11.21.3` (`pnpm`/`yarn` absent). Use **npm workspaces**.
2. **`better-sqlite3@13.2.0` Isolation**: Uses bundled N-API `prebuilds/win32-x64.node` and runs cleanly on system `node.exe` + `vitest`, **but hard-crashes (`4294930435`) inside `electron@29.4.6`** in both main-process and `ELECTRON_RUN_AS_NODE=1` modes. Therefore:
   - `better-sqlite3@13.2.0` MUST be a dependency of `apps/api` **only** (never `apps/desktop` or `apps/web`).
   - Do **NOT** approve `better-sqlite3` `node-gyp rebuild` install scripts in npm 11.
   - `apps/desktop` MUST spawn **system `node.exe`** (`ONEPILL_NODE_PATH` or `'node'`) to run `apps/api/dist/index.js`.
3. **Python Voice Worker Isolation (`services/voice-worker`)**: Uses Python `3.12.10` in an isolated `.venv` (`services/voice-worker/.venv/Scripts/python.exe`) for `faster-whisper`, `pycaw`, `pyttsx3`, and `FastAPI`/`uvicorn`. If `.venv` is absent or `ONEPILL_DISABLE_VOICE_WORKER=1`, `apps/desktop` and `apps/api` gracefully degrade and run full POS + Stock Import + SQLite voice settings without failing boot.
4. **Electron `29.4.6` Binary Extraction**: Pin `"electron": "29.4.6"` (cached in `%LOCALAPPDATA%\electron\Cache`). Because npm 11 skips `postinstall` and `extract-zip@2.0.1` silently exits on Node `v26.15.0`, `scripts/ensure-electron.mjs` extracts the cached zip via PowerShell `Expand-Archive` and writes `node_modules/electron/path.txt`.
5. **Paths with Spaces & Playwright**: Workspace path contains spaces (`my app new\billing sooooftware`); all `spawn()` calls MUST use `shell: false` with arg arrays. Install `@playwright/test` with `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1` and run browser tests with `channel: 'chrome'` / `_electron.launch()`.
6. **Zero `window.localStorage` (`C8`)**: Auth tokens use `window.sessionStorage`; all application and voice/speaker settings persist in SQLite `settings` (`GET/PATCH /api/settings`).

---

## Code Layout

```text
1pill-voice-offline/
├── package.json                  # npm workspaces root + build/typecheck/test/start/smoke scripts
├── package-lock.json
├── .npmrc                        # fund=false, audit=false
├── .gitignore                    # Excludes node_modules, dist, .venv, whisper-models, *.bin/*.onnx
├── tsconfig.base.json            # Shared strict TypeScript compiler defaults
├── PROJECT.md                    # Authoritative architecture, feature inventory, contracts
├── TEST_INFRA.md                 # E2E test infrastructure spec
├── TEST_READY.md                 # E2E test readiness signal
├── scripts/
│   ├── ensure-electron.mjs       # Extracts cached electron-v29.4.6 zip via PowerShell Expand-Archive
│   └── start-desktop.mjs         # Launches Electron with ONEPILL_NODE_PATH=process.execPath
├── packages/
│   └── shared/                   # @1pill/shared (DTOs, cut-strip math, FEFO, stockImport, voice parser)
│       ├── package.json
│       ├── tsconfig.json
│       └── src/
├── apps/
│   ├── api/                      # @1pill/api (Express + better-sqlite3@13.2.0 + vitest)
│   │   ├── package.json
│   │   ├── tsconfig.json
│   │   ├── vitest.config.ts
│   │   └── src/
│   │       ├── index.ts          # Server entrypoint (PORT=0 handshake, IPC shutdown, static dist)
│   │       ├── app.ts            # Express app factory + medicine_vocab.txt export
│   │       ├── db/               # Connection, 10-table schema + voice_spoken_text migration, seed
│   │       ├── auth/             # scrypt PIN hashing, HMAC session tokens, auth middleware
│   │       ├── services/         # Medicine search, FEFO & cut-strip billing, stockImport, voice, settings
│   │       ├── routes/           # /api/health, /auth, /medicines, /bills, /settings, /stock-import, /voice
│   │       └── __tests__/        # Unit + integration Vitest suites (M1, M2, M3)
│   ├── web/                      # @1pill/web (React 18 + TypeScript + Vite)
│   │   ├── package.json
│   │   ├── tsconfig.json
│   │   ├── vite.config.ts
│   │   ├── index.html
│   │   └── src/
│   │       ├── main.tsx
│   │       ├── App.tsx
│   │       ├── api/client.ts
│   │       ├── components/       # PinLoginScreen, PosScreen, MedicineSearchPanel, DraftBillPanel,
│   │       │                     # HeldBillsPanel, ImportStockPage, VoiceSettingsPage
│   │       ├── types/desktop.d.ts
│   │       └── styles/pos.css
│   └── desktop/                  # @1pill/desktop (Electron 29.4.6 main + preload; NO better-sqlite3)
│       ├── package.json
│       ├── tsconfig.json
│       └── src/
│           ├── main.ts           # API + optional non-blocking Python voice-worker orchestration
│           └── preload.ts        # Hardened contextBridge desktopBridge
├── services/
│   └── voice-worker/             # Offline Python 3.12 FastAPI voice worker (faster-whisper + pycaw + pyttsx3)
│       ├── requirements.txt
│       ├── app/                  # config.py, vocab.py, wakeword.py, asr.py, audio.py, main.py
│       └── tests/                # pytest suite (echo gate, pycaw fallback, wake-word, vocab, FastAPI endpoints)
└── e2e/                          # Playwright E2E suite (Tiers 1-5, stock-import, voice-pos)
```

---

## Feature Inventory

| # | Feature | Description | Milestone | Source |
|---|---------|-------------|-----------|--------|
| 1 | `FEAT-MON-01` | npm workspaces root (`packages/*`, `apps/*`), `.npmrc`, `tsconfig.base.json`, unified `typecheck`/`build`/`test`/`start` scripts | M1 | survey_1, survey_3 |
| 2 | `FEAT-MON-02` | `scripts/ensure-electron.mjs` & `scripts/start-desktop.mjs` (`ONEPILL_NODE_PATH`) | M1 | survey_1 |
| 3 | `FEAT-SHR-01` | `@1pill/shared` pure TS DTO contracts (`UserDto`, `MedicineWithStockDto`, `BillWithItemsDto`, `BillItemDto`, `StockImport*`, `Voice*`) | M1–M3 | survey_1–3 |
| 4 | `FEAT-SHR-02` | `@1pill/shared` pure cut-strip paise math (`calculateCutStripPricing`), FEFO (`selectFefoBatch`), stock import validation, & voice transcript parser (`parseVoiceTranscript`, `scoreMedicineMatch`) | M1–M3 | survey_1–3 |
| 5 | `FEAT-DB-01` | SQLite connection manager (`better-sqlite3@13.2.0`, `WAL`, `synchronous=FULL`, `foreign_keys=ON`) | M1 | survey_2 |
| 6 | `FEAT-DB-02` | Complete 10-table SQLite schema + idempotent `bill_items.voice_spoken_text` migration | M1, M3 | survey_2 |
| 7 | `FEAT-AUTH-01` | Salted `crypto.scryptSync` PIN hashing + per-boot HMAC-SHA256 bearer token & auth middleware | M1 | survey_2 |
| 8 | `FEAT-SEED-01` | Idempotent startup seeding (`admin`/`1234`, 5 medicines, 11 batches, `voice_aliases`, `distributor_templates`, `settings`) | M1 | survey_2 |
| 9 | `FEAT-API-01` | Express app factory + `PORT=0` readiness handshake, static `WEB_DIST_DIR`, IPC shutdown, `medicine_vocab.txt` startup export | M1–M3 | survey_1–3 |
| 10 | `FEAT-API-02` | Medicine search (`GET /api/medicines?q=`, `GET /api/medicines/:id`) with reservation-aware available units & FEFO | M1 | survey_2 |
| 11 | `FEAT-API-03` | Persistent SQLite `DRAFT`/`HELD`/`PAID`/`UDHAAR` billing endpoints (`hold`, `resume`, `finalize`, `settings` GET/PATCH/PUT) | M1, M3 | survey_2, survey_3 |
| 12 | `FEAT-IMP-01` | Bulk Distributor Stock Import (`/api/stock-import/templates`, `/parse`, `/preview`, `/confirm`), `.csv`/`.xlsx`/`.xls`, `medicine_vocab.txt` export, `<ImportStockPage />` | M2 | M2 |
| 13 | `FEAT-VCE-01` | `services/voice-worker` Python FastAPI worker: `faster-whisper` (`small`/`int8` CPU default, Indian languages), `medicine_vocab.txt` hot-reload, `"bill"`/`"add"` wake-word gate, `pycaw` speaker ducking + `pyttsx3` TTS + ~200 ms half-duplex echo gate | M3 | M3-R1 |
| 14 | `FEAT-VCE-02` | `/api/voice/*` service & routes: `ADD_ITEM` (alias-first, ambiguous strength, salt substitute), `UNDO_LAST`, `REMOVE_ITEM`, `HOLD_BILL`, `RESUME_BILL`, `UDHAAR_BILL` (`customers_khata` + `khata_ledger`), `CLOSE_BILL`, `POST /api/voice/aliases` self-learning | M3 | M3-R2 |
| 15 | `FEAT-WEB-01` | Startup `<PinLoginScreen />` (`admin`/`1234`, numeric keypad, `sessionStorage` token, error handling) | M1 | survey_3 |
| 16 | `FEAT-WEB-02` | `<PosScreen />`, `<MedicineSearchPanel />`, `<DraftBillPanel />`, `<HeldBillsPanel />`: FEFO, cut-strip toggle, Hold/Resume UI, Voice Status header badge, self-learning Replace mode (`item-replace-<id>`), zero `localStorage` | M1, M3 | survey_3, M3-R3 |
| 17 | `FEAT-WEB-03` | `<VoiceSettingsPage />`: SQLite-persisted Speaker Feedback Mode (`VOICE_CHIME`, `CHIME_ONLY`, `MUTE_TOTALS`), Whisper model selector, Microphone selector, Test Speaker Ducking, offline Voice Command Simulator | M3 | M3-R3 |
| 18 | `FEAT-DSK-01` | `apps/desktop` hardened Electron main + preload spawning system `node.exe` (`apps/api`) and optional non-blocking `services/voice-worker`, strict CSP, tree-kill cleanup (`taskkill /T /F`) | M1, M3 | M3-R3 |

---

## Milestones

| # | Name | Scope | Status |
|---|------|-------|--------|
| M1 | Foundation, POS Billing & Electron Shell | `@1pill/shared`, `apps/api`, `apps/web`, `apps/desktop`, E2E Tiers 1–5 (124/124 E2E + smoke) | DONE |
| M2 | Bulk Distributor Stock Import & Voice Vocab | `packages/shared/src/stockImport.ts`, `/api/stock-import/*`, `ImportStockPage`, `medicine_vocab.txt` export, `stock-import` E2E | DONE |
| M3 | Offline Voice Worker & Full-Stack Voice Billing | `services/voice-worker` (R1), `@1pill/shared` voice parser + `apps/api` `/api/voice/*` & `PATCH /api/settings` (R2), `apps/web` + `apps/desktop` integration (R3), `voice-pos` E2E | IN PROGRESS (R1–R3 implemented; M3-E2E next) |

---

## Interface Contracts

### 1. `@1pill/shared` (`packages/shared/src/index.ts`)
- **Billing & Stock DTOs**: `UserRole`, `UnitType`, `BillStatus`, `PaymentMode`, `UserDto`, `BatchAvailabilityDto`, `MedicineWithStockDto`, `BillItemDto` (includes `spokenText?: string | null`), `BillWithItemsDto`, `ApiErrorResponse`, `StockImport*`, `DistributorTemplateDto`.
- **Voice DTOs**:
  - `SpeakerFeedbackMode = 'VOICE_CHIME' | 'CHIME_ONLY' | 'MUTE_TOTALS'`
  - `WhisperModelSize = 'base' | 'small' | 'medium' | 'large-v3-turbo'`
  - `VoiceWorkerState = 'idle' | 'listening' | 'processing' | 'speaking'`
  - `VoiceIntentType = 'ADD_ITEM' | 'UNDO_LAST' | 'REMOVE_ITEM' | 'HOLD_BILL' | 'RESUME_BILL' | 'UDHAAR_BILL' | 'CLOSE_BILL' | 'UNKNOWN'`
  - `VoiceCommandStatus = 'EXECUTED' | 'AMBIGUOUS_STRENGTH' | 'OUT_OF_STOCK_SUBSTITUTE' | 'NO_MATCH' | 'CONFLICT' | 'ERROR'`
  - `VoiceCommandRequest`, `VoiceCommandResponse`, `VoiceCustomerDto`, `VoiceAliasUpsertRequest`, `VoiceAliasDto`, `VoiceDeviceDto`, `VoiceStatusResponse`.
- **Pure Functions**:
  - Pricing & FEFO: `round2`, `calculateCutStripPricing`, `selectFefoBatch`.
  - Stock Import: `STOCK_IMPORT_FIELDS`, `NEAR_EXPIRY_DAYS`, `DEFAULT_VOICE_DOSAGE_TERMS`, `parseExpiryDate`, `calculateImportedQtyUnits`, `isNearExpiry`, `hasPriceChangePaise`, `validateAndNormalizeImportInput`, `suggestColumnMapping`.
  - Voice: `parseVoiceTranscript`, `normalizeMedicineTerm`, `normalizeSaltComposition`, `extractMedicineStrength`, `stripMedicineStrength`, `scoreMedicineMatch`.

### 2. Process & Environment Contract (`apps/desktop` ↔ `apps/api` ↔ `services/voice-worker`)
- Environment variables passed to `apps/api`:
  - `HOST=127.0.0.1`, `PORT=0` (standalone default `3001`)
  - `ONEPILL_DATA_DIR=<dir>` (also honors `DATA_DIR` / `DB_PATH`; DB `<dataDir>/1pill-pharmacy.db`, vocab `<dataDir>/medicine_vocab.txt`)
  - `WEB_DIST_DIR=<path to apps/web/dist>`
  - `ONEPILL_VOICE_WORKER_URL=http://127.0.0.1:<voicePort>` (set when `.venv/Scripts/python.exe` is present and `ONEPILL_DISABLE_VOICE_WORKER !== '1'`)
- Environment variables passed to `services/voice-worker`:
  - `HOST=127.0.0.1`, `PORT=<reservedVoicePort>` (supports `PORT=0`)
  - `ONEPILL_DATA_DIR=<dir>`, `ONEPILL_API_BASE_URL=http://127.0.0.1:<apiPort>`
- Stdout readiness lines:
  - `apps/api`: `{"event":"1pill-api-listening","port":<number>,"host":"127.0.0.1","dbPath":"<path>"}`
  - `services/voice-worker`: `{"event":"1pill-voice-listening","port":<number>,"host":"127.0.0.1"}`
- Shutdown: `apps/desktop` sends IPC `{ type: 'shutdown' }` to `apps/api` and `POST /shutdown` to `services/voice-worker`, falling back to `taskkill /PID <pid> /T /F` in `stopApiServer()`, `stopVoiceWorker()`, and `will-quit`.

### 3. Express REST API Contract (`apps/api` ↔ `apps/web`)
- Core & Auth: `GET /api/health` (unauth), `POST /api/auth/login` (unauth), `POST /api/auth/logout`, `GET /api/auth/me`.
- Medicines & Billing: `GET /api/medicines`, `GET /api/medicines/:id`, `GET/POST/PATCH/DELETE /api/bills/draft`, `POST /api/bills/draft/items`, `PATCH/DELETE /api/bills/draft/items/:itemId`, `POST /api/bills/draft/hold`, `POST /api/bills/draft/finalize`, `GET /api/bills?status=...`, `GET /api/bills/:id`, `POST /api/bills/:id/resume`.
- Settings: `GET /api/settings`, `PATCH /api/settings`, `PUT /api/settings` (validates `voice_speaker_mode`, `voice_whisper_model`, `voice_microphone_device`, blocks `seed_v1_completed`, syncs `/config` to `voice-worker`).
- Stock Import: `GET/POST /api/stock-import/templates`, `POST /api/stock-import/parse`, `POST /api/stock-import/preview`, `POST /api/stock-import/confirm`.
- Voice: `GET /api/voice/status`, `GET /api/voice/devices`, `POST /api/voice/test-speaker-ducking`, `POST /api/voice/listen`, `POST /api/voice/command`, `GET /api/voice/aliases`, `POST /api/voice/aliases`.

### 4. Web UI `data-testid` Contract (`apps/web` ↔ `e2e`)
- Login: `pin-login-screen`, `login-username-input`, `login-pin-input`, `pin-dots`, `keypad-0`..`keypad-9`, `keypad-backspace`, `keypad-clear`, `login-submit-button`, `pin-error` (`role="alert"`).
- POS Header & Nav: `pos-screen`, `pos-header`, `nav-pos-tab`, `nav-import-tab`, `nav-voice-settings-tab`, `voice-status-badge` (`data-voice-state`), `db-status-badge` (`'SQLite: Connected'`/`'SQLite: Offline'`), `current-user-badge`, `logout-button`.
- Search: `medicine-search-panel`, `medicine-search-input`, `medicine-row-<id>`, `medicine-name-<id>`, `medicine-salt-<id>`, `search-unit-strip-<id>`, `search-unit-tablet-<id>`, `search-qty-<id>`, `add-medicine-<id>`.
- Draft & Held Bills: `draft-bill-panel`, `bill-status-badge`, `draft-save-status` (`'Saved'`/`'Save failed'`), `empty-bill-state`, `bill-items-list`, `bill-item-<itemId>`, `item-voice-tag-<itemId>`, `item-batch-<itemId>`, `item-expiry-<itemId>`, `item-pack-size-<itemId>`, `item-unit-strip-<itemId>`, `item-unit-tablet-<itemId>`, `item-qty-dec-<itemId>`, `item-qty-input-<itemId>`, `item-qty-inc-<itemId>`, `item-unit-price-<itemId>`, `item-gst-<itemId>`, `item-line-total-<itemId>`, `item-replace-<itemId>`, `item-remove-<itemId>`, `pos-error-banner` (`role="alert"`), `bill-item-count`, `bill-total`, `hold-bill-button`, `clear-draft-button`, `held-bills-panel`, `held-bill-row-<id>`, `resume-held-bill-<id>`, `empty-held-bills`, `replace-mode-banner`, `cancel-replace-btn`, `voice-alias-learned-banner`.
- Import Stock: `import-stock-page`, `import-file-input`, `import-error-banner`, `import-info-banner`, `import-success-banner`, `column-mapping-section`, `template-select`, `template-name-input`, `save-template-btn`, `map-select-<field>`, `preview-import-btn`, `import-preview-section`, `confirm-import-btn`, `import-preview-table`, `preview-row-<rowIndex>`, `skip-row-<rowIndex>`.
- Voice & Speaker Settings: `voice-settings-page`, `voice-settings-status`, `speaker-mode-voice-chime`, `speaker-mode-chime-only`, `speaker-mode-mute-totals`, `whisper-model-select`, `microphone-select`, `test-speaker-ducking-btn`, `voice-command-input`, `voice-command-submit-btn`, `voice-command-feedback`.
