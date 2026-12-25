# E2E Test Infrastructure Specification (`1pill-voice-offline` — Milestones 1–3)

## 1. Overview & Methodology

The `e2e/` suite implements a **requirement-driven, opaque-box, multi-tier test pyramid plus Milestone 2 & 3 feature suites** built with `@playwright/test@1.66.1` and strict TypeScript (`e2e/tsconfig.json`). All expectations are derived strictly from `.agents/teamwork/ORIGINAL_REQUEST.md` and `PROJECT.md` Interface Contracts without coupling to internal implementation files in `apps/api`, `apps/web`, or `apps/desktop`.

### Windows Runtime & Isolation Constraints
- **No Browser Downloads**: Configured with `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1` and `channel: 'chrome'` (uses pre-installed Windows Chrome).
- **Electron Launch**: Desktop scenarios use Playwright `_electron.launch()` targeting `apps/desktop` with `ONEPILL_NODE_PATH=process.execPath`, `ONEPILL_HEADLESS=1`, and an isolated temp `ONEPILL_DATA_DIR`.
- **API Black-Box Process Control**: API/SQLite tests spawn `apps/api/dist/index.js` via `node.exe` (`shell: false`, `windowsHide: true`, `PORT=0`, `HOST=127.0.0.1`), wait for the JSON stdout readiness line `{"event":"1pill-api-listening",...}` and `GET /api/health` (`200 OK`), and shut down via Node IPC `{ type: 'shutdown' }` (with Windows `taskkill /PID <pid> /T /F` fallback).
- **Voice Worker Process Control**: Milestone 3 Electron tests monitor `python.exe` (`services/voice-worker` / `-m app.main`) via `listProjectVoiceWorkerProcesses()` alongside `listProjectApiNodeProcesses()` to guarantee zero orphaned child processes on exit.
- **Zero Flake Discipline**: `workers: 1`, `retries: 0`, condition-based waits (`waitForResponse`, `expect.poll`, Playwright auto-waiting assertions), zero `waitForTimeout()` calls, and retry-based temp directory cleanup (`afterEach`/`afterAll`) so Windows SQLite/WAL file locks are never left behind.

---

## 2. Feature Inventory (Core & Milestone 2–3 Features)

| ID | Feature | Requirement Source | Primary Verification Channel(s) |
|---|---|---|---|
| **F1** | **DB 10-Table Init & Local Data Folder** | `ORIGINAL_REQUEST.md` R2, AC1; `PROJECT.md` `FEAT-DB-01`, `FEAT-DB-02` | Process spawn + `better-sqlite3` schema/PRAGMA inspection + `GET /api/health` |
| **F2** | **Local PIN Auth & Session Security** | `ORIGINAL_REQUEST.md` R3, AC2; `PROJECT.md` `FEAT-AUTH-01`, `FEAT-WEB-01/02` | `POST /api/auth/login`, `/me`, `/logout`, DB `scrypt` hash check, Chrome UI (`PinLoginScreen`) |
| **F3** | **Idempotent Seed Data (5 Medicines, 11 Batches)** | `ORIGINAL_REQUEST.md` R3, AC3; `PROJECT.md` `FEAT-SEED-01` | SQLite catalog inspection, `(Qty + Free) * Pack` check, restart idempotency |
| **F4** | **Medicine Search (Name, Salt & Voice Aliases)** | `ORIGINAL_REQUEST.md` R4; `PROJECT.md` `FEAT-API-02`, `FEAT-WEB-03` | `GET /api/medicines?q=`, `GET /api/medicines/:id`, Chrome UI (`MedicineSearchPanel`) |
| **F5** | **Cut-Strip Math (`STRIP` / `TABLET` / `UNIT`) & INR Precision** | `ORIGINAL_REQUEST.md` R4, AC4; `PROJECT.md` `FEAT-SHR-02` | `POST/PATCH /api/bills/draft/items`, exact paise ratio `(qtyUnits * mrp) / packSize`, GST extraction |
| **F6** | **FEFO Batch Selection** | `ORIGINAL_REQUEST.md` R4, AC5; `PROJECT.md` `FEAT-SHR-02`, `FEAT-API-03` | Expired exclusion (`DL2509`), earliest sufficient batch, boundary skip (`45` vs `46`), `409` conflicts, `allowSplit` |
| **F7** | **Persistent `DRAFT` Bill Across Edits & Restarts** | `ORIGINAL_REQUEST.md` R4, AC6; `PROJECT.md` `FEAT-API-03`, `FEAT-WEB-04` | Immediate SQLite writes, draft reservations, `/hold`, `/resume`, `/finalize`, API & Electron restart recovery |
| **F8** | **Electron Desktop Lifecycle & Offline Integration** | `ORIGINAL_REQUEST.md` R1, AC8; `PROJECT.md` `FEAT-DSK-01..03` | `PORT=0` binding, static UI serving, `_electron.launch()`, `contextIsolation`, zero orphan `node.exe` |
| **F9** | **Bulk Distributor Stock Import & `medicine_vocab.txt`** | Milestone 2 Stock Import | CSV/XLSX upload, template saving, preview flags, atomic import, `medicine_vocab.txt` update (`stock-import`) |
| **F10** | **Voice POS, Speaker Ducking, Self-Learning Aliases & Held Bills** | Milestone 3 `R1`–`R3`, AC | POS Voice Status badge, SQLite-backed Voice & Speaker Settings, Held Bills conflict/resume, `voice_aliases`, Electron + Python FastAPI `voice-worker` & graceful fallback (`voice-pos`) |

---

## 3. E2E Suite Architecture

```text
e2e/
├── package.json
├── tsconfig.json                      # Strict CommonJS TS config (tsc --noEmit)
├── playwright.config.ts               # workers: 1, retries: 0, channel: 'chrome', 7 projects
├── helpers/
│   ├── constants.ts                   # Paths, 10 required tables, 5 medicines / 11 batches seed oracle
│   ├── tempDir.ts                     # Isolated ONEPILL_DATA_DIR & Windows retry-cleanup
│   ├── dbInspector.ts                 # Read-only better-sqlite3 inspection helpers
│   ├── apiProcess.ts                  # Child API launcher, 1pill-api-listening handshake, IPC shutdown
│   ├── electronApp.ts                 # _electron.launch wrapper + Win32 node.exe & voice-worker orphan tracker
│   └── uiActions.ts                   # Deterministic data-testid Playwright Page helpers
└── tests/
    ├── tier1-features.spec.ts         # 44 happy-path equivalence tests (>= 5 per feature)
    ├── tier2-boundaries.spec.ts       # 44 boundary, corner & negative tests (>= 5 per feature)
    ├── tier3-combinations.spec.ts     # 10 cross-feature pairwise integration tests
    ├── tier4-scenarios.spec.ts        # 6 end-to-end desktop & browser pharmacy scenarios
    ├── tier5-adversarial.spec.ts      # 20 white-box adversarial API, Web & Desktop hardening tests
    ├── stock-import.spec.ts           # 1 Milestone 2 bulk distributor stock import E2E test
    └── voice-pos.spec.ts              # 5 Milestone 3 Voice POS, Settings, Held Bills & Desktop tests
```

---

## 4. Tier 4 Real-World Pharmacy Scenarios & `voice-pos` Suite

1. **S1 — Cold Boot to Restart Draft Restoration (`_electron.launch`)**: Launches Electron in fresh `ONEPILL_DATA_DIR`, verifies PIN login screen, rejects `9999` with `pin-error`, logs in with `1234`, searches `"Paracetamol"` (adds 1 `STRIP` `Dolo 650` -> `DL2600`) and `"Pan-D"` (adds 5 `TABLET`s -> `PD2612`), verifies `₹106.93`, closes Electron, verifies zero orphan `node.exe`, relaunches Electron on same `ONEPILL_DATA_DIR`, logs in `1234`, verifies exact 2-item `DRAFT` restored, closes cleanly.
2. **S2 — Electron Counter Shift Cart Lifecycle**: Adds `Augmentin 625 Duo` and `Telma 40`, increments qty via stepper, removes item, reloads Electron window (`page.reload()`), clears draft, relaunches Electron and verifies empty bill state persists.
3. **S3 — Stock Overflow & FEFO Skip Recovery**: Forces `DL2600` skip to `DL2601` (`4` strips = `60` units), triggers `409` `pos-error-banner` (`15` strips) without losing existing cart, then adds `Azithral 500`.
4. **S4 — Mid-Shift Lock/Logout & Re-Authentication**: Builds draft in Electron, clicks `logout-button`, tests wrong PIN rejection on re-entry, unlocks with `1234`, verifies draft intact.
5. **S5 — Chrome Browser POS Flow + SQLite Cross-Check**: Uses system Chrome against `apps/api` + `apps/web/dist`, keypad PIN entry, salt search (`Azithromycin`, `Pantoprazole`), loose tablets (`Pan-D` 15 tablets = `220.00` exact), and verifies SQLite `bills`/`bill_items` rows match UI totals.
6. **S6 — Cross-Restart Sale Finalization + Held Bill Resume Into Electron**: Holds Bill #1 and finalizes Bill #2 (`PAID`, deducting `AG790` stock) via API, resumes Bill #1, then launches Electron against the same `ONEPILL_DATA_DIR` to verify the resumed `DRAFT` and deducted batch stock.
7. **`voice-pos` (`M3-E2E-1`..`M3-E2E-5`)**:
   - `M3-E2E-1`: POS Voice Status badge (`Voice: Idle`) + Voice & Speaker Settings persistence across reload, logout/re-login, and SQLite `settings` table (`0` `localStorage`).
   - `M3-E2E-2`: Held Bills UI flow — hold draft, `409 ACTIVE_DRAFT_EXISTS` conflict guard preserving active draft, clear draft, and resume held bill.
   - `M3-E2E-3`: Offline Voice Command simulator + self-learning replacement (`voice_aliases` table updated in SQLite and hit on subsequent voice command).
   - `M3-E2E-4`: Electron desktop + live Python FastAPI `voice-worker` `/health`, speaker ducking test via UI (`Speaker ducking test passed`), and clean exit with zero `node.exe` / `python.exe` orphans.
   - `M3-E2E-5`: Electron desktop with `ONEPILL_DISABLE_VOICE_WORKER=1` boots gracefully (`voiceWorkerStatus: 'unavailable'`), runs offline voice command simulator via SQLite, and exits with zero orphans.

---

## 5. Quality Thresholds

- **Typecheck**: `npx tsc -p e2e/tsconfig.json --noEmit` must exit `0`.
- **Playwright Project Counts**:
  - `tier1`: **44 tests** (`>= 40`, `>= 5` per feature)
  - `tier2`: **44 tests** (`>= 40`, `>= 5` per feature)
  - `tier3`: **10 tests** (`>= 8`)
  - `tier4`: **6 tests** (`>= 5`)
  - `tier5`: **20 tests** (white-box adversarial API, Web & Desktop hardening)
  - `stock-import`: **1 test** (Milestone 2 bulk stock import)
  - `voice-pos`: **5 tests** (Milestone 3 Voice POS, Settings, Held Bills & Desktop integration)
  - **Total**: **130 tests across 7 files**
- **Pass Threshold**: 100% pass rate (`130/130`) with `retries: 0` and zero orphaned `node.exe` / `python.exe` / `electron.exe` processes.
