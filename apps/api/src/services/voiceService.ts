import type Database from 'better-sqlite3';
import {
  DEFAULT_VOICE_DOSAGE_TERMS,
  extractMedicineStrength,
  normalizeMedicineTerm,
  normalizeSaltComposition,
  parseVoiceTranscript,
  scoreMedicineMatch,
  selectFefoBatch,
  stripMedicineStrength,
  type BillItemDto,
  type MedicineWithStockDto,
  type UnitType,
  type VoiceAliasDto,
  type VoiceAliasUpsertRequest,
  type VoiceCommandRequest,
  type VoiceCommandResponse,
  type VoiceCustomerDto,
  type VoiceDeviceDto,
  type VoiceStatusResponse,
  type VoiceWorkerState,
} from '@1pill/shared';
import {
  addItemToDraft,
  deleteDraftItem,
  finalizeDraft,
  getDraftBill,
  holdDraft,
  listBills,
  resumeHeldBill,
} from './billService';
import { localTodayIsoDate } from './date';
import { AppError } from './errors';
import {
  getBatchAvailabilityForMedicine,
  getMedicineById,
  listMedicines,
} from './medicineService';
import { getVoiceSettings } from './settingsService';
import { exportMedicineVocab } from './stockImportService';

interface VoiceAliasRow {
  id: number;
  alias: string;
  medicine_id: number;
  medicine_name: string;
  default_unit_type: UnitType | null;
  confidence_boost: number;
}

interface CustomerKhataRow {
  id: number;
  name: string;
  current_balance: number;
}

function getVoiceWorkerBaseUrl(): string | null {
  const raw = process.env.ONEPILL_VOICE_WORKER_URL?.trim();
  return raw ? raw.replace(/\/+$/, '') : null;
}

async function fetchWorkerJson<T>(
  path: string,
  init?: RequestInit,
  timeoutMs = 1500,
): Promise<T | null> {
  const baseUrl = getVoiceWorkerBaseUrl();
  if (!baseUrl) {
    return null;
  }

  try {
    const res = await fetch(`${baseUrl}${path}`, {
      ...init,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      return null;
    }
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

async function notifyWorkerSpeak(
  db: Database.Database,
  text: string,
  isTotal: boolean,
): Promise<void> {
  if (!text.trim()) return;
  const baseUrl = getVoiceWorkerBaseUrl();
  if (!baseUrl) return;

  const { speakerMode } = getVoiceSettings(db);
  const speakPromise = fetchWorkerJson(
    '/speak',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text,
        isTotal,
        mode: speakerMode,
      }),
    },
    15_000,
  );

  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    speakPromise.then(() => undefined),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, 250);
    }),
  ]);
  if (timer !== undefined) {
    clearTimeout(timer);
  }
}

function formatBrandTitle(rawQuery: string): string {
  const cleaned = rawQuery.trim().replace(/\s+/g, ' ');
  if (!cleaned) return '';
  return cleaned
    .split(' ')
    .map((word) =>
      word.length > 0
        ? word[0].toUpperCase() + word.slice(1).toLowerCase()
        : word,
    )
    .join(' ');
}

function mapAliasRow(row: VoiceAliasRow): VoiceAliasDto {
  return {
    id: row.id,
    alias: row.alias,
    medicineId: row.medicine_id,
    medicineName: row.medicine_name,
    defaultUnitType: row.default_unit_type,
    confidenceBoost: row.confidence_boost,
  };
}

function findAliasMatch(
  db: Database.Database,
  candidates: string[],
): VoiceAliasRow | undefined {
  const uniqueTerms = Array.from(
    new Set(candidates.map((c) => c.trim()).filter(Boolean)),
  );
  if (uniqueTerms.length === 0) return undefined;

  const stmt = db.prepare(
    `SELECT
       va.id,
       va.alias,
       va.medicine_id,
       m.name AS medicine_name,
       va.default_unit_type,
       va.confidence_boost
     FROM voice_aliases va
     INNER JOIN medicines m ON m.id = va.medicine_id
     WHERE m.is_active = 1 AND LOWER(va.alias) = LOWER(?)
     ORDER BY va.confidence_boost DESC, va.id DESC
     LIMIT 1`,
  );

  for (const term of uniqueTerms) {
    const row = stmt.get(term) as VoiceAliasRow | undefined;
    if (row) return row;
  }

  return undefined;
}

function findStrengthVariants(
  allMedicines: MedicineWithStockDto[],
  query: string,
): MedicineWithStockDto[] {
  const normQuery = normalizeMedicineTerm(query);
  if (!normQuery) return [];

  return allMedicines.filter((med) => {
    const baseBrand = stripMedicineStrength(med.name);
    if (baseBrand === normQuery) {
      return true;
    }
    const normName = normalizeMedicineTerm(med.name);
    return (
      normName.startsWith(`${normQuery} `) &&
      extractMedicineStrength(med.name) !== null
    );
  });
}

function findSaltSubstitutes(
  allMedicines: MedicineWithStockDto[],
  target: MedicineWithStockDto,
  requestedQtyUnits: number,
  asOfDate: string,
): MedicineWithStockDto[] {
  const targetSalt = normalizeSaltComposition(target.saltComposition);
  if (!targetSalt) return [];

  const inStockSameSalt = allMedicines.filter(
    (med) =>
      med.id !== target.id &&
      normalizeSaltComposition(med.saltComposition) === targetSalt &&
      med.totalAvailableUnits > 0,
  );

  // Prefer substitutes that can satisfy the full requestedQtyUnits via FEFO
  return inStockSameSalt.sort((a, b) => {
    const aFefo = 'batch' in selectFefoBatch(a.batches, requestedQtyUnits, asOfDate);
    const bFefo = 'batch' in selectFefoBatch(b.batches, requestedQtyUnits, asOfDate);
    if (aFefo !== bFefo) {
      return aFefo ? -1 : 1;
    }
    if (a.totalAvailableUnits !== b.totalAvailableUnits) {
      return b.totalAvailableUnits - a.totalAvailableUnits;
    }
    return a.name.localeCompare(b.name);
  });
}

function formatUnitSpeech(unitType: UnitType, qty: number): string {
  if (unitType === 'STRIP') {
    return qty === 1 ? 'strip' : 'strips';
  }
  if (unitType === 'TABLET') {
    return qty === 1 ? 'tablet' : 'tablets';
  }
  return qty === 1 ? 'unit' : 'units';
}

export function listVoiceAliases(db: Database.Database): VoiceAliasDto[] {
  const rows = db
    .prepare(
      `SELECT
         va.id,
         va.alias,
         va.medicine_id,
         m.name AS medicine_name,
         va.default_unit_type,
         va.confidence_boost
       FROM voice_aliases va
       INNER JOIN medicines m ON m.id = va.medicine_id
       WHERE m.is_active = 1
       ORDER BY va.confidence_boost DESC, va.alias ASC`,
    )
    .all() as VoiceAliasRow[];

  return rows.map(mapAliasRow);
}

export function upsertVoiceAlias(
  db: Database.Database,
  dbPath: string,
  input: VoiceAliasUpsertRequest,
): VoiceAliasDto {
  if (
    !input ||
    typeof input.spokenText !== 'string' ||
    !input.spokenText.trim()
  ) {
    throw new AppError(
      400,
      'INVALID_INPUT',
      'spokenText must be a non-empty string.',
    );
  }
  if (
    typeof input.medicineId !== 'number' ||
    !Number.isSafeInteger(input.medicineId) ||
    input.medicineId < 1
  ) {
    throw new AppError(
      400,
      'INVALID_INPUT',
      'medicineId must be a positive safe integer.',
    );
  }

  let defaultUnitType: UnitType | null = null;
  if (input.defaultUnitType !== undefined && input.defaultUnitType !== null) {
    if (
      input.defaultUnitType !== 'STRIP' &&
      input.defaultUnitType !== 'TABLET' &&
      input.defaultUnitType !== 'UNIT'
    ) {
      throw new AppError(
        400,
        'INVALID_INPUT',
        'defaultUnitType must be STRIP, TABLET, UNIT, or null.',
      );
    }
    defaultUnitType = input.defaultUnitType;
  }

  const medicine = db
    .prepare('SELECT id, name FROM medicines WHERE id = ? AND is_active = 1')
    .get(input.medicineId) as { id: number; name: string } | undefined;

  if (!medicine) {
    throw new AppError(
      404,
      'MEDICINE_NOT_FOUND',
      `Active medicine ${input.medicineId} was not found.`,
    );
  }

  const aliasText = input.spokenText.trim();

  db.prepare(
    `INSERT INTO voice_aliases (alias, medicine_id, default_unit_type, confidence_boost)
     VALUES (?, ?, ?, 1.5)
     ON CONFLICT (alias) DO UPDATE SET
       medicine_id = excluded.medicine_id,
       default_unit_type = COALESCE(excluded.default_unit_type, voice_aliases.default_unit_type),
       confidence_boost = voice_aliases.confidence_boost + 0.5`,
  ).run(aliasText, medicine.id, defaultUnitType);

  const saved = db
    .prepare(
      `SELECT
         va.id,
         va.alias,
         va.medicine_id,
         m.name AS medicine_name,
         va.default_unit_type,
         va.confidence_boost
       FROM voice_aliases va
       INNER JOIN medicines m ON m.id = va.medicine_id
       WHERE LOWER(va.alias) = LOWER(?)`,
    )
    .get(aliasText) as VoiceAliasRow;

  if (dbPath !== ':memory:') {
    exportMedicineVocab(db, dbPath);
  }

  return mapAliasRow(saved);
}

function countVocabTerms(db: Database.Database): number {
  const medRows = db
    .prepare(
      `SELECT DISTINCT m.name
       FROM medicines m
       INNER JOIN batches b ON b.medicine_id = m.id
       WHERE m.is_active = 1 AND b.qty_units > 0`,
    )
    .all() as Array<{ name: string }>;

  const aliasRows = db
    .prepare(
      `SELECT DISTINCT va.alias
       FROM voice_aliases va
       INNER JOIN medicines m ON m.id = va.medicine_id
       WHERE m.is_active = 1`,
    )
    .all() as Array<{ alias: string }>;

  const terms = new Set<string>(DEFAULT_VOICE_DOSAGE_TERMS);
  for (const r of medRows) {
    if (r.name.trim()) terms.add(r.name.trim());
  }
  for (const r of aliasRows) {
    if (r.alias.trim()) terms.add(r.alias.trim());
  }
  return terms.size;
}

export async function getVoiceStatus(
  db: Database.Database,
): Promise<VoiceStatusResponse> {
  const settings = getVoiceSettings(db);
  const vocabCount = countVocabTerms(db);

  const workerStatus = await fetchWorkerJson<{
    ok?: boolean;
    state?: VoiceWorkerState;
    model?: string;
    speakerMode?: string;
    microphoneDevice?: string;
    vocabCount?: number;
    micAvailable?: boolean;
    lastError?: string | null;
    lastCommandSeq?: number;
  }>('/status');

  if (!workerStatus) {
    return {
      workerAvailable: false,
      state: 'idle',
      model: settings.whisperModel,
      speakerMode: settings.speakerMode,
      microphoneDevice: settings.microphoneDevice,
      vocabCount,
      micAvailable: false,
      lastError: null,
      lastCommandSeq: 0,
    };
  }

  return {
    workerAvailable: true,
    state: workerStatus.state ?? 'idle',
    model: settings.whisperModel,
    speakerMode: settings.speakerMode,
    microphoneDevice: settings.microphoneDevice,
    vocabCount:
      typeof workerStatus.vocabCount === 'number' && workerStatus.vocabCount > 0
        ? workerStatus.vocabCount
        : vocabCount,
    micAvailable: workerStatus.micAvailable ?? false,
    lastError: workerStatus.lastError ?? null,
    lastCommandSeq:
      typeof workerStatus.lastCommandSeq === 'number'
        ? workerStatus.lastCommandSeq
        : 0,
  };
}

export async function getVoiceDevices(): Promise<{
  workerAvailable: boolean;
  devices: VoiceDeviceDto[];
}> {
  const workerDevices = await fetchWorkerJson<{
    devices?: VoiceDeviceDto[];
  }>('/devices');

  if (!workerDevices || !Array.isArray(workerDevices.devices)) {
    return {
      workerAvailable: false,
      devices: [
        {
          id: 'default',
          name: 'System Default Microphone',
          isDefault: true,
        },
      ],
    };
  }

  return {
    workerAvailable: true,
    devices: workerDevices.devices,
  };
}

export async function testSpeakerDucking(message?: string): Promise<{
  ok: boolean;
  workerAvailable: boolean;
  ducked: boolean;
  duckedSessions: number;
  restored: boolean;
  fallbackReason?: string | null;
}> {
  const result = await fetchWorkerJson<{
    ok?: boolean;
    ducked?: boolean;
    duckedSessions?: number;
    restored?: boolean;
    fallbackReason?: string | null;
  }>(
    '/test-speaker-ducking',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(message ? { message } : {}),
    },
    15_000,
  );

  if (!result) {
    return {
      ok: false,
      workerAvailable: false,
      ducked: false,
      duckedSessions: 0,
      restored: false,
      fallbackReason: 'Voice worker offline',
    };
  }

  return {
    ok: result.ok ?? true,
    workerAvailable: true,
    ducked: Boolean(result.ducked),
    duckedSessions: Number(result.duckedSessions ?? 0),
    restored: Boolean(result.restored),
    fallbackReason: result.fallbackReason ?? null,
  };
}

export async function setVoiceListening(
  _db: Database.Database,
  _dbPath: string,
  active: boolean,
  authToken?: string,
): Promise<{
  ok: boolean;
  workerAvailable: boolean;
  state: VoiceWorkerState;
}> {
  const endpoint = active ? '/listen/start' : '/listen/stop';
  const init: RequestInit = active
    ? {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(authToken ? { authToken } : {}),
      }
    : {
        method: 'POST',
      };
  const result = await fetchWorkerJson<{
    ok?: boolean;
    state?: VoiceWorkerState;
  }>(endpoint, init);

  if (!result) {
    return {
      ok: false,
      workerAvailable: false,
      state: 'idle',
    };
  }

  return {
    ok: result.ok ?? true,
    workerAvailable: true,
    state: result.state ?? (active ? 'listening' : 'idle'),
  };
}

function executeVoiceCommandSync(
  db: Database.Database,
  userId: number,
  input: VoiceCommandRequest,
  asOfDate: string,
): { response: VoiceCommandResponse; isTotal: boolean } {
  const parsed = parseVoiceTranscript(input.transcript);

  if (parsed.intent === 'UNKNOWN') {
    return {
      isTotal: false,
      response: {
        intent: 'UNKNOWN',
        status: 'NO_MATCH',
        spokenFeedback:
          'Command not recognized. Try "bill add 1 strip dolo 650" or "next bill".',
        draft: getDraftBill(db),
      },
    };
  }

  if (parsed.intent === 'UNDO_LAST') {
    const draft = getDraftBill(db);
    if (!draft || draft.items.length === 0) {
      return {
        isTotal: false,
        response: {
          intent: 'UNDO_LAST',
          status: 'CONFLICT',
          spokenFeedback: 'Nothing to undo in current bill',
          draft,
          errorCode: 'EMPTY_BILL',
        },
      };
    }

    const lastItem = draft.items[draft.items.length - 1];
    const updatedDraft = deleteDraftItem(db, lastItem.id);
    return {
      isTotal: false,
      response: {
        intent: 'UNDO_LAST',
        status: 'EXECUTED',
        spokenFeedback: `Removed ${lastItem.medicineName}`,
        draft: updatedDraft,
      },
    };
  }

  if (parsed.intent === 'REMOVE_ITEM') {
    const draft = getDraftBill(db);
    if (!draft || draft.items.length === 0) {
      return {
        isTotal: false,
        response: {
          intent: 'REMOVE_ITEM',
          status: 'CONFLICT',
          spokenFeedback: 'Current bill is empty',
          draft,
          errorCode: 'EMPTY_BILL',
        },
      };
    }

    const aliasHit = findAliasMatch(db, [
      parsed.query,
      normalizeMedicineTerm(parsed.query),
    ]);

    let targetItem: BillItemDto | undefined;
    if (aliasHit) {
      for (let i = draft.items.length - 1; i >= 0; i -= 1) {
        if (draft.items[i].medicineId === aliasHit.medicine_id) {
          targetItem = draft.items[i];
          break;
        }
      }
    }

    if (!targetItem) {
      let bestScore = 0;
      for (const item of draft.items) {
        const nameScore = scoreMedicineMatch(
          parsed.query,
          item.medicineName,
          item.saltComposition,
        );
        const spokenScore = item.spokenText
          ? scoreMedicineMatch(parsed.query, item.spokenText)
          : 0;
        const score = Math.max(nameScore, spokenScore);
        if (score >= 0.55 && score >= bestScore) {
          bestScore = score;
          targetItem = item;
        }
      }
    }

    if (!targetItem) {
      return {
        isTotal: false,
        response: {
          intent: 'REMOVE_ITEM',
          status: 'NO_MATCH',
          spokenFeedback: `${parsed.query} is not in the current bill`,
          draft,
        },
      };
    }

    const updatedDraft = deleteDraftItem(db, targetItem.id);
    return {
      isTotal: false,
      response: {
        intent: 'REMOVE_ITEM',
        status: 'EXECUTED',
        spokenFeedback: `Removed ${targetItem.medicineName}`,
        draft: updatedDraft,
      },
    };
  }

  if (parsed.intent === 'HOLD_BILL') {
    try {
      const held = holdDraft(db);
      return {
        isTotal: false,
        response: {
          intent: 'HOLD_BILL',
          status: 'EXECUTED',
          spokenFeedback: `Bill ${held.id} placed on hold`,
          draft: null,
          bill: held,
        },
      };
    } catch (err) {
      if (err instanceof AppError) {
        return {
          isTotal: false,
          response: {
            intent: 'HOLD_BILL',
            status: 'CONFLICT',
            spokenFeedback: err.message,
            draft: getDraftBill(db),
            errorCode: err.code,
          },
        };
      }
      throw err;
    }
  }

  if (parsed.intent === 'RESUME_BILL') {
    const heldBills = listBills(db, { status: 'HELD', limit: 100 });
    if (heldBills.length === 0) {
      return {
        isTotal: false,
        response: {
          intent: 'RESUME_BILL',
          status: 'NO_MATCH',
          spokenFeedback: 'No held bills found',
          draft: getDraftBill(db),
          errorCode: 'BILL_NOT_FOUND',
        },
      };
    }

    let target = heldBills[0];
    if (parsed.heldBillRef !== undefined && parsed.heldBillRef !== null) {
      const refNum = parsed.heldBillRef;
      const byId = heldBills.find((b) => b.id === refNum);
      if (byId) {
        target = byId;
      } else if (refNum >= 1 && refNum <= heldBills.length) {
        target = heldBills[refNum - 1];
      } else {
        return {
          isTotal: false,
          response: {
            intent: 'RESUME_BILL',
            status: 'NO_MATCH',
            spokenFeedback: `Held bill ${refNum} not found`,
            draft: getDraftBill(db),
            errorCode: 'BILL_NOT_FOUND',
          },
        };
      }
    }

    try {
      const resumed = resumeHeldBill(db, target.id);
      return {
        isTotal: false,
        response: {
          intent: 'RESUME_BILL',
          status: 'EXECUTED',
          spokenFeedback: `Resumed bill ${resumed.id}`,
          draft: resumed,
          bill: resumed,
        },
      };
    } catch (err) {
      if (err instanceof AppError) {
        return {
          isTotal: false,
          response: {
            intent: 'RESUME_BILL',
            status: 'CONFLICT',
            spokenFeedback:
              err.code === 'ACTIVE_DRAFT_EXISTS'
                ? 'Finish or hold current bill before resuming'
                : err.message,
            draft: getDraftBill(db),
            errorCode: err.code,
          },
        };
      }
      throw err;
    }
  }

  if (parsed.intent === 'UDHAAR_BILL') {
    const draft = getDraftBill(db);
    if (!draft || draft.items.length === 0) {
      return {
        isTotal: false,
        response: {
          intent: 'UDHAAR_BILL',
          status: 'CONFLICT',
          spokenFeedback: 'Current bill is empty',
          draft,
          errorCode: draft ? 'EMPTY_BILL' : 'DRAFT_NOT_FOUND',
        },
      };
    }

    const customerQuery = parsed.query.trim();
    if (!customerQuery) {
      return {
        isTotal: false,
        response: {
          intent: 'UDHAAR_BILL',
          status: 'ERROR',
          spokenFeedback: 'Say customer name for udhaar',
          draft,
          errorCode: 'CUSTOMER_REQUIRED',
        },
      };
    }

    let customer = db
      .prepare(
        `SELECT id, name, current_balance
         FROM customers_khata
         WHERE is_active = 1 AND LOWER(TRIM(name)) = LOWER(TRIM(?))
         ORDER BY id ASC
         LIMIT 1`,
      )
      .get(customerQuery) as CustomerKhataRow | undefined;

    if (!customer) {
      const info = db
        .prepare('INSERT INTO customers_khata (name) VALUES (?)')
        .run(customerQuery);
      customer = db
        .prepare(
          'SELECT id, name, current_balance FROM customers_khata WHERE id = ?',
        )
        .get(Number(info.lastInsertRowid)) as CustomerKhataRow;
    }

    const bill = finalizeDraft(
      db,
      userId,
      { status: 'UDHAAR', customerId: customer.id },
      asOfDate,
    );
    const updatedCustomer = db
      .prepare(
        'SELECT id, name, current_balance FROM customers_khata WHERE id = ?',
      )
      .get(customer.id) as CustomerKhataRow;

    const customerDto: VoiceCustomerDto = {
      id: updatedCustomer.id,
      name: updatedCustomer.name,
      currentBalance: updatedCustomer.current_balance,
    };

    return {
      isTotal: true,
      response: {
        intent: 'UDHAAR_BILL',
        status: 'EXECUTED',
        spokenFeedback: `Udhaar bill saved for ${customerDto.name}, total rupees ${bill.totalAmount}`,
        draft: null,
        bill,
        customer: customerDto,
      },
    };
  }

  if (parsed.intent === 'CLOSE_BILL') {
    const draft = getDraftBill(db);
    if (!draft || draft.items.length === 0) {
      return {
        isTotal: false,
        response: {
          intent: 'CLOSE_BILL',
          status: 'CONFLICT',
          spokenFeedback: 'Current bill is empty',
          draft,
          errorCode: draft ? 'EMPTY_BILL' : 'DRAFT_NOT_FOUND',
        },
      };
    }

    const paymentMode = parsed.paymentMode ?? 'CASH';
    const bill = finalizeDraft(
      db,
      userId,
      { status: 'PAID', paymentMode },
      asOfDate,
    );

    return {
      isTotal: true,
      response: {
        intent: 'CLOSE_BILL',
        status: 'EXECUTED',
        spokenFeedback: `${paymentMode} bill closed, total rupees ${bill.totalAmount}`,
        draft: null,
        bill,
      },
    };
  }

  // ADD_ITEM
  if (!parsed.query) {
    return {
      isTotal: false,
      response: {
        intent: 'ADD_ITEM',
        status: 'NO_MATCH',
        spokenFeedback: 'Specify a medicine name to add',
        draft: getDraftBill(db),
      },
    };
  }

  const allMedicines = listMedicines(db, { asOfDate });
  const queryStrength = extractMedicineStrength(parsed.query);
  const normQuery = normalizeMedicineTerm(parsed.query);

  // Guardrail #3: Check ambiguous strength BEFORE generic brand alias resolution
  // when query omits an explicit numeric strength and >= 2 active medicines match the base brand.
  if (queryStrength === null) {
    const strengthVariants = findStrengthVariants(allMedicines, parsed.query);
    if (strengthVariants.length >= 2) {
      return {
        isTotal: false,
        response: {
          intent: 'ADD_ITEM',
          status: 'AMBIGUOUS_STRENGTH',
          spokenFeedback: `${formatBrandTitle(parsed.query)} — confirm strength`,
          draft: getDraftBill(db),
          candidates: strengthVariants,
        },
      };
    }
  }

  let matchedMedicine: MedicineWithStockDto | null = null;
  let effectiveUnitType: UnitType = parsed.unitType;

  // 1. Self-learning alias lookup in SQLite voice_aliases BEFORE fuzzy matching
  const aliasHit = findAliasMatch(db, [
    parsed.query,
    normQuery,
    parsed.cleanedTranscript,
    parsed.rawTranscript,
  ]);
  if (aliasHit) {
    matchedMedicine = getMedicineById(db, aliasHit.medicine_id, { asOfDate });
    if (!parsed.unitSpecified && aliasHit.default_unit_type) {
      effectiveUnitType = aliasHit.default_unit_type;
    }
  }

  // 2. Fuzzy matching against active medicines when no alias matched
  if (!matchedMedicine) {
    let bestMed: MedicineWithStockDto | null = null;
    let bestScore = 0;

    for (const med of allMedicines) {
      const score = scoreMedicineMatch(
        parsed.query,
        med.name,
        med.saltComposition,
      );
      if (score > bestScore) {
        bestScore = score;
        bestMed = med;
      }
    }

    if (bestMed && bestScore >= 0.55) {
      matchedMedicine = bestMed;
    }
  }

  if (!matchedMedicine) {
    return {
      isTotal: false,
      response: {
        intent: 'ADD_ITEM',
        status: 'NO_MATCH',
        spokenFeedback: `No medicine found matching ${parsed.query}`,
        draft: getDraftBill(db),
      },
    };
  }

  const requestedQtyUnits =
    effectiveUnitType === 'STRIP'
      ? parsed.qty * matchedMedicine.packSize
      : parsed.qty;

  const batches = getBatchAvailabilityForMedicine(
    db,
    matchedMedicine.id,
    asOfDate,
  );
  const fefoResult = selectFefoBatch(batches, requestedQtyUnits, asOfDate);

  const canSplit =
    input.allowSplit === true &&
    !('batch' in fefoResult) &&
    fefoResult.errorCode === 'INSUFFICIENT_SINGLE_BATCH_STOCK' &&
    matchedMedicine.totalAvailableUnits >= requestedQtyUnits;

  if (!('batch' in fefoResult) && !canSplit) {
    const substitutes = findSaltSubstitutes(
      allMedicines,
      matchedMedicine,
      requestedQtyUnits,
      asOfDate,
    );

    if (substitutes.length > 0) {
      const bestSub = substitutes[0];
      return {
        isTotal: false,
        response: {
          intent: 'ADD_ITEM',
          status: 'OUT_OF_STOCK_SUBSTITUTE',
          spokenFeedback: `Out of stock — ${bestSub.name} available`,
          draft: getDraftBill(db),
          matchedMedicine,
          substitute: bestSub,
          candidates: substitutes,
        },
      };
    }

    return {
      isTotal: false,
      response: {
        intent: 'ADD_ITEM',
        status: 'CONFLICT',
        spokenFeedback: `${matchedMedicine.name} is out of stock`,
        draft: getDraftBill(db),
        matchedMedicine,
        errorCode: fefoResult.errorCode,
      },
    };
  }

  const added = addItemToDraft(
    db,
    userId,
    {
      medicineId: matchedMedicine.id,
      qty: parsed.qty,
      unitType: effectiveUnitType,
      allowSplit: input.allowSplit === true,
      voiceSpokenText: parsed.query,
    },
    asOfDate,
  );

  return {
    isTotal: false,
    response: {
      intent: 'ADD_ITEM',
      status: 'EXECUTED',
      spokenFeedback: `Added ${parsed.qty} ${formatUnitSpeech(effectiveUnitType, parsed.qty)} ${matchedMedicine.name}`,
      draft: added.draft,
      matchedMedicine,
      addedItems: added.addedItems,
    },
  };
}

export async function executeVoiceCommand(
  db: Database.Database,
  userId: number,
  input: VoiceCommandRequest,
  asOfDate: string = localTodayIsoDate(),
): Promise<VoiceCommandResponse> {
  if (!input || typeof input.transcript !== 'string') {
    throw new AppError(
      400,
      'INVALID_INPUT',
      'transcript must be a string.',
    );
  }

  const { response, isTotal } = executeVoiceCommandSync(
    db,
    userId,
    input,
    asOfDate,
  );

  await notifyWorkerSpeak(db, response.spokenFeedback, isTotal);
  return response;
}

export interface VoiceModelStatusResponse {
  workerAvailable: boolean;
  model: string;
  downloaded: boolean;
  downloadDir?: string;
}

export async function getVoiceModelStatus(
  db: Database.Database,
  model?: string,
): Promise<VoiceModelStatusResponse> {
  const settings = getVoiceSettings(db);
  const targetModel = model?.trim() || settings.whisperModel;
  const workerRes = await fetchWorkerJson<{
    model?: string;
    downloaded?: boolean;
    downloadDir?: string;
  }>(`/models/status?model=${encodeURIComponent(targetModel)}`);

  if (!workerRes) {
    return {
      workerAvailable: false,
      model: targetModel,
      downloaded: false,
    };
  }

  return {
    workerAvailable: true,
    model: workerRes.model ?? targetModel,
    downloaded: Boolean(workerRes.downloaded),
    downloadDir: workerRes.downloadDir,
  };
}

export async function downloadVoiceModel(
  db: Database.Database,
  model?: string,
): Promise<VoiceModelStatusResponse & { ok: boolean; message: string }> {
  const settings = getVoiceSettings(db);
  const targetModel = model?.trim() || settings.whisperModel;
  const workerRes = await fetchWorkerJson<{
    ok?: boolean;
    model?: string;
    downloaded?: boolean;
    downloadDir?: string;
  }>(
    '/models/download',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: targetModel }),
    },
    300_000,
  );

  if (!workerRes) {
    return {
      ok: false,
      workerAvailable: false,
      model: targetModel,
      downloaded: false,
      message:
        'Python voice worker is not running. Manual & CSV billing remain available offline.',
    };
  }

  return {
    ok: Boolean(workerRes.ok),
    workerAvailable: true,
    model: workerRes.model ?? targetModel,
    downloaded: Boolean(workerRes.downloaded),
    downloadDir: workerRes.downloadDir,
    message: `Offline voice pack (${workerRes.model ?? targetModel}) is ready for offline use.`,
  };
}
