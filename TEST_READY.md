# E2E Test Suite Ready (`TEST_READY.md`)

**Status:** READY & VERIFIED (Milestones 1–3)  
**Suite Type:** Requirement-Driven Opaque-Box Multi-Tier + Feature Playwright Suite (`@playwright/test@1.66.1`)  
**Total Tests:** **130 tests** across 7 projects (`e2e/tests/*.spec.ts`)  
**TypeScript Check:** `npx tsc -p e2e/tsconfig.json --noEmit` — **PASS (0 errors)**  
**Discovery Check:** `npx playwright test --config=e2e/playwright.config.ts --list` — **130 tests in 7 files**

---

## 1. Prerequisites Before Running E2E Suite

Ensure all workspace packages are compiled before running the E2E suite:

```powershell
npm run build
npm run setup:electron
```

> Environment notes: `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1` is enforced automatically by `e2e/playwright.config.ts`. Browser UI tests use pre-installed Windows Chrome (`channel: 'chrome'`), and Desktop tests launch `node_modules/electron/dist/electron.exe` via Playwright `_electron.launch()`. Milestone 3 `voice-pos` (`M3-E2E-4`) also requires `services/voice-worker/.venv/Scripts/python.exe`.

---

## 2. Exact Runner Commands

### Run Full Suite (All 7 Projects Sequentially, `workers: 1`)
```powershell
npx playwright test --config=e2e/playwright.config.ts
```

### Run Individual Projects
```powershell
# Tier 1: Core Feature Happy Paths (44 tests)
npx playwright test --config=e2e/playwright.config.ts --project=tier1

# Tier 2: Boundary, Corner & Negative Cases (44 tests)
npx playwright test --config=e2e/playwright.config.ts --project=tier2

# Tier 3: Cross-Feature Pairwise Combinations (10 tests)
npx playwright test --config=e2e/playwright.config.ts --project=tier3

# Tier 4: Real-World Pharmacy Desktop & Browser Scenarios (6 tests)
npx playwright test --config=e2e/playwright.config.ts --project=tier4

# Tier 5: White-Box Adversarial API, Web & Desktop Hardening (20 tests)
npx playwright test --config=e2e/playwright.config.ts --project=tier5

# Stock Import: Milestone 2 Bulk Distributor Stock Import (1 test)
npx playwright test --config=e2e/playwright.config.ts --project=stock-import

# Voice POS: Milestone 3 Voice POS, Settings, Held Bills & Desktop Integration (5 tests)
npx playwright test --config=e2e/playwright.config.ts --project=voice-pos
```

### Verify TypeScript & Test Listing
```powershell
npx tsc -p e2e/tsconfig.json --noEmit
npx playwright test --config=e2e/playwright.config.ts --list
```

---

## 3. Coverage Summary

| Project | File | Scope | Test Count | Required Minimum |
|---|---|---|---|---|
| **`tier1`** | `e2e/tests/tier1-features.spec.ts` | Happy-path equivalence classes across all 8 core features | **44** | >= 40 (>= 5/feature) |
| **`tier2`** | `e2e/tests/tier2-boundaries.spec.ts` | Boundary, corner, constraint & error cases across all 8 core features | **44** | >= 40 (>= 5/feature) |
| **`tier3`** | `e2e/tests/tier3-combinations.spec.ts` | Cross-feature pairwise integration (API + DB + Chrome UI) | **10** | >= 8 |
| **`tier4`** | `e2e/tests/tier4-scenarios.spec.ts` | Full Electron & Chrome pharmacy desktop workflows | **6** | >= 5 |
| **`tier5`** | `e2e/tests/tier5-adversarial.spec.ts` | White-box adversarial API, Web & Desktop lifecycle hardening | **20** | — |
| **`stock-import`** | `e2e/tests/stock-import.spec.ts` | Milestone 2 bulk CSV/XLSX import, templates & `medicine_vocab.txt` | **1** | — |
| **`voice-pos`** | `e2e/tests/voice-pos.spec.ts` | Milestone 3 Voice Status badge, SQLite Voice Settings, Held Bills, `voice_aliases`, Electron + Python `voice-worker` & graceful disable | **5** | — |
| **Total** | — | **7 Playwright projects** | **130** | — |

---

## 4. Feature Coverage Checklist

- [x] **F1 — DB 10-Table Init & Local Data Folder**: 5 Tier 1 + 5 Tier 2 tests (`1pill-pharmacy.db`, WAL/FULL/FK, 10 tables, `DB_PATH`, spaces in path, `CHECK`/`FK`/`UNIQUE` constraints)
- [x] **F2 — Local PIN Auth & Session Security**: 6 Tier 1 + 6 Tier 2 tests (`scrypt` hash, `1234` login, `/me`, `/logout`, `400`/`401` rejections, UI keyboard & keypad login, `pin-error` alert)
- [x] **F3 — Idempotent Seed Data (5 Medicines, 11 Batches)**: 5 Tier 1 + 5 Tier 2 tests (5 medicines, 11 batches with `(Qty+Free)*Pack`, `voice_aliases`, `distributor_templates`, restart idempotency, post-sale stock preservation)
- [x] **F4 — Medicine Search (Name, Salt & Voice Aliases)**: 5 Tier 1 + 5 Tier 2 tests (empty query, name/salt/alias matching, `GET /api/medicines/:id`, SQL wildcard resilience, UI search recovery)
- [x] **F5 — Cut-Strip Math (`STRIP` / `TABLET` / `UNIT`) & GST Precision**: 6 Tier 1 + 6 Tier 2 tests (`STRIP`/`TABLET`/`UNIT`, repeating decimal `Pan-D` 5 & 15 tablets exact `220.00`, GST extraction, `400`/`404` invalid inputs)
- [x] **F6 — FEFO Batch Selection**: 5 Tier 1 + 6 Tier 2 tests (expired `DL2509` exclusion, earliest batch selection, `45` vs `46` boundary skip, `INSUFFICIENT_SINGLE_BATCH_STOCK`, `allowSplit`, `INSUFFICIENT_STOCK`, explicit expired batch rejection)
- [x] **F7 — Persistent `DRAFT` Bill Across Edits & Restarts**: 6 Tier 1 + 6 Tier 2 tests (immediate SQLite sync, `PATCH`/`DELETE`, API restart recovery, empty hold/finalize `400`, `UDHAAR` validation, UI `pos-error-banner`)
- [x] **F8 — Electron Desktop Lifecycle & Offline Integration**: 6 Tier 1 + 5 Tier 2 tests (`127.0.0.1:0` handshake, static UI serving, IPC shutdown, `_electron.launch()`, `contextIsolation`/`nodeIntegration=false`, popup blocking, multi-instance temp `ONEPILL_DATA_DIR`, zero orphan `node.exe`)
- [x] **Cross-Feature & Adversarial Coverage**: 10 Tier 3 pairwise tests + 6 Tier 4 Electron/Chrome workflows + 20 Tier 5 adversarial hardening tests
- [x] **F9 — Bulk Distributor Stock Import (Milestone 2)**: 1 `stock-import` test (CSV upload, template persistence, preview flags, atomic import, `medicine_vocab.txt` update)
- [x] **F10 — Voice POS, Speaker Ducking, Held Bills & Python Worker (Milestone 3)**: 5 `voice-pos` tests (`M3-E2E-1`..`M3-E2E-5` covering Voice Status badge, SQLite Voice & Speaker Settings, Held Bills 409 conflict & resume, Voice Command simulator + `voice_aliases` self-learning, live Electron + Python `voice-worker` ducking, and `ONEPILL_DISABLE_VOICE_WORKER=1` graceful mode with zero `node.exe`/`python.exe` orphans)
