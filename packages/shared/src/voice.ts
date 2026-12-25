import type { UnitType, VoiceIntentType } from './types';

export interface ParsedVoiceCommand {
  rawTranscript: string;
  cleanedTranscript: string;
  intent: VoiceIntentType;
  qty: number;
  unitType: UnitType;
  unitSpecified: boolean;
  query: string;
  paymentMode?: 'CASH' | 'UPI';
  heldBillRef?: number | null;
}

const NUMBER_WORDS: Record<string, number> = {
  one: 1,
  ek: 1,
  two: 2,
  do: 2,
  three: 3,
  teen: 3,
  tin: 3,
  four: 4,
  char: 4,
  chaar: 4,
  five: 5,
  paanch: 5,
  panch: 5,
  six: 6,
  chhe: 6,
  che: 6,
  seven: 7,
  saat: 7,
  sat: 7,
  eight: 8,
  aath: 8,
  ath: 8,
  nine: 9,
  nau: 9,
  nao: 9,
  ten: 10,
  das: 10,
  eleven: 11,
  gyarah: 11,
  twelve: 12,
  barah: 12,
  thirteen: 13,
  fourteen: 14,
  fifteen: 15,
  pandrah: 15,
  twenty: 20,
  bees: 20,
  thirty: 30,
};

const UNIT_SYNONYMS: Record<string, UnitType> = {
  strip: 'STRIP',
  strips: 'STRIP',
  patta: 'STRIP',
  patte: 'STRIP',
  patti: 'STRIP',
  pack: 'STRIP',
  packs: 'STRIP',
  box: 'STRIP',
  boxes: 'STRIP',
  tablet: 'TABLET',
  tablets: 'TABLET',
  tab: 'TABLET',
  tabs: 'TABLET',
  goli: 'TABLET',
  goliya: 'TABLET',
  capsule: 'TABLET',
  capsules: 'TABLET',
  cap: 'TABLET',
  caps: 'TABLET',
  pill: 'TABLET',
  pills: 'TABLET',
  unit: 'UNIT',
  units: 'UNIT',
  bottle: 'UNIT',
  bottles: 'UNIT',
  syrup: 'UNIT',
  syrups: 'UNIT',
  vial: 'UNIT',
  vials: 'UNIT',
  tube: 'UNIT',
  tubes: 'UNIT',
  sachet: 'UNIT',
  sachets: 'UNIT',
  piece: 'UNIT',
  pieces: 'UNIT',
  pc: 'UNIT',
  pcs: 'UNIT',
};

function parsePositiveIntToken(token: string | undefined): number | null {
  if (!token) return null;
  const lower = token.toLowerCase();
  if (/^\d+$/.test(lower)) {
    const val = Number.parseInt(lower, 10);
    return Number.isSafeInteger(val) && val >= 1 ? val : null;
  }
  const wordVal = NUMBER_WORDS[lower];
  return wordVal !== undefined ? wordVal : null;
}

function cleanRawSpacing(text: string): string {
  return text
    .replace(/[.,!?;:]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function normalizeMedicineTerm(text: string): string {
  return text
    .toLowerCase()
    .replace(/[-_/.]+/g, ' ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function normalizeSaltComposition(text: string): string {
  return text
    .toLowerCase()
    .replace(/(\d)\s+(mg|mcg|ml|gm|g|iu)\b/gi, '$1$2')
    .replace(/[+/,_-]+/g, ' ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function extractMedicineStrength(text: string): string | null {
  const normalized = text
    .toLowerCase()
    .replace(/[-_/]+/g, ' ')
    .trim();
  if (!normalized) return null;

  const matches: string[] = [];
  const regex = /\b(\d+(?:\.\d+)?)(?:\s*(?:mg|mcg|ml|gm|g|iu|%))?\b/gi;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(normalized)) !== null) {
    matches.push(match[1]);
  }
  return matches.length > 0 ? matches.join(' ') : null;
}

export function stripMedicineStrength(text: string): string {
  return normalizeMedicineTerm(
    text
      .toLowerCase()
      .replace(/\b\d+(?:\.\d+)?\s*(?:mg|mcg|ml|gm|g|iu|%)?\b/gi, ' '),
  );
}

function levenshteinDistance(a: string, b: string): number {
  const m = a.length;
  const n = b.length;
  if (m === 0) return n;
  if (n === 0) return m;

  const prev = new Array<number>(n + 1);
  const curr = new Array<number>(n + 1);

  for (let j = 0; j <= n; j += 1) {
    prev[j] = j;
  }

  for (let i = 1; i <= m; i += 1) {
    curr[0] = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j += 1) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      curr[j] = Math.min(
        prev[j] + 1,
        curr[j - 1] + 1,
        prev[j - 1] + cost,
      );
    }
    for (let j = 0; j <= n; j += 1) {
      prev[j] = curr[j];
    }
  }

  return prev[n];
}

function tokenSimilarity(a: string, b: string): number {
  if (a === b) return 1;
  const maxLen = Math.max(a.length, b.length);
  if (maxLen === 0) return 0;
  return Math.max(0, 1 - levenshteinDistance(a, b) / maxLen);
}

export function scoreMedicineMatch(
  query: string,
  candidateName: string,
  saltComposition?: string,
): number {
  const q = normalizeMedicineTerm(query);
  const name = normalizeMedicineTerm(candidateName);
  if (!q || !name) return 0;

  if (q === name) return 1.0;

  const qStrength = extractMedicineStrength(q);
  const nameStrength = extractMedicineStrength(name);

  // If both specify explicit numeric strengths and they differ, heavily penalize
  const strengthMismatch =
    qStrength !== null && nameStrength !== null && qStrength !== nameStrength;

  let score = 0;

  const baseName = stripMedicineStrength(name);
  if (!qStrength && baseName === q) {
    score = Math.max(score, 0.92);
  }

  if (name.startsWith(`${q} `)) {
    score = Math.max(score, 0.9);
  } else if (name.startsWith(q)) {
    score = Math.max(score, 0.86);
  }

  const wholeSim = tokenSimilarity(q, name);
  score = Math.max(score, wholeSim);

  const qTokens = q.split(' ').filter(Boolean);
  const nameTokens = name.split(' ').filter(Boolean);

  if (qTokens.length > 0 && nameTokens.length > 0) {
    let tokenSum = 0;
    for (const qt of qTokens) {
      let best = 0;
      for (const nt of nameTokens) {
        best = Math.max(best, tokenSimilarity(qt, nt));
      }
      tokenSum += best;
    }
    const avgTokenScore = tokenSum / qTokens.length;
    const coverageBonus =
      qTokens.length <= nameTokens.length
        ? avgTokenScore * 0.95
        : avgTokenScore * 0.85;
    score = Math.max(score, coverageBonus);
  }

  if (saltComposition) {
    const salt = normalizeMedicineTerm(saltComposition);
    if (salt) {
      if (q === salt) {
        score = Math.max(score, 0.8);
      } else {
        const saltSim = tokenSimilarity(q, salt) * 0.78;
        const saltTokens = salt.split(' ').filter(Boolean);
        let saltTokenSum = 0;
        for (const qt of qTokens) {
          let best = 0;
          for (const st of saltTokens) {
            best = Math.max(best, tokenSimilarity(qt, st));
          }
          saltTokenSum += best;
        }
        const saltCoverage =
          qTokens.length > 0 ? (saltTokenSum / qTokens.length) * 0.76 : 0;
        score = Math.max(score, saltSim, saltCoverage);
      }
    }
  }

  if (strengthMismatch) {
    score *= 0.3;
  }

  return Number(Math.min(1, Math.max(0, score)).toFixed(4));
}

export function parseVoiceTranscript(transcript: string): ParsedVoiceCommand {
  const rawTranscript = transcript;
  const cleanedInitial = cleanRawSpacing(transcript);
  if (!cleanedInitial) {
    return {
      rawTranscript,
      cleanedTranscript: '',
      intent: 'UNKNOWN',
      qty: 1,
      unitType: 'STRIP',
      unitSpecified: false,
      query: '',
    };
  }

  const tokens = cleanedInitial.split(' ');
  let wakeWordPresent = false;
  let workingTokens = [...tokens];

  // Strip optional leading wake word "bill" (e.g. "bill add ...", "bill undo", "bill next bill")
  if (
    workingTokens.length > 1 &&
    workingTokens[0].toLowerCase().replace(/[,:]+$/, '') === 'bill'
  ) {
    wakeWordPresent = true;
    workingTokens = workingTokens.slice(1);
  }

  // Strip trailing courtesy filler
  if (
    workingTokens.length > 1 &&
    /^(please|thanks|thank)$/i.test(workingTokens[workingTokens.length - 1])
  ) {
    workingTokens = workingTokens.slice(0, -1);
  }

  const cleanedTranscript = workingTokens.join(' ').trim();
  const lower = cleanedTranscript.toLowerCase();

  // 1. UNDO_LAST
  if (
    /^(?:undo|undo last|undo item|remove last|remove last item|cancel last|cancel last item|delete last|delete last item)$/.test(
      lower,
    )
  ) {
    return {
      rawTranscript,
      cleanedTranscript,
      intent: 'UNDO_LAST',
      qty: 1,
      unitType: 'STRIP',
      unitSpecified: false,
      query: '',
    };
  }

  // 2. HOLD_BILL
  if (
    /^(?:hold bill|hold this bill|hold current bill|park bill|park this bill|hold|park)$/.test(
      lower,
    )
  ) {
    return {
      rawTranscript,
      cleanedTranscript,
      intent: 'HOLD_BILL',
      qty: 1,
      unitType: 'STRIP',
      unitSpecified: false,
      query: '',
    };
  }

  // 3. RESUME_BILL
  const resumeMatch = lower.match(
    /^(?:resume|unhold|recall)(?:\s+(?:held\s+)?bill)?(?:\s+([a-z0-9]+))?$/,
  );
  if (resumeMatch) {
    const refToken = resumeMatch[1];
    const parsedRef = parsePositiveIntToken(refToken);
    if (!refToken || parsedRef !== null) {
      return {
        rawTranscript,
        cleanedTranscript,
        intent: 'RESUME_BILL',
        qty: 1,
        unitType: 'STRIP',
        unitSpecified: false,
        query: '',
        heldBillRef: parsedRef,
      };
    }
  }

  // 4. CLOSE_BILL
  if (/^(?:next bill|close bill|cash bill|close cash|close bill cash|paid cash)$/.test(lower)) {
    return {
      rawTranscript,
      cleanedTranscript,
      intent: 'CLOSE_BILL',
      qty: 1,
      unitType: 'STRIP',
      unitSpecified: false,
      query: '',
      paymentMode: 'CASH',
    };
  }
  if (/^(?:upi bill|close upi|close bill upi|paid upi)$/.test(lower)) {
    return {
      rawTranscript,
      cleanedTranscript,
      intent: 'CLOSE_BILL',
      qty: 1,
      unitType: 'STRIP',
      unitSpecified: false,
      query: '',
      paymentMode: 'UPI',
    };
  }

  // 5. UDHAAR_BILL
  const udhaarMatch = cleanedTranscript.match(
    /^(?:udhaar|udhar|credit|khata)(?:\s+bill)?(?:\s+(?:to|for))?(?:\s+(.+))?$/i,
  );
  if (udhaarMatch) {
    const customerQuery = (udhaarMatch[1] ?? '').trim();
    return {
      rawTranscript,
      cleanedTranscript,
      intent: 'UDHAAR_BILL',
      qty: 1,
      unitType: 'STRIP',
      unitSpecified: false,
      query: customerQuery,
    };
  }

  // 6. REMOVE_ITEM
  const removeMatch = cleanedTranscript.match(
    /^(?:cancel|remove|delete)(?:\s+(?:item|medicine))?(?:\s+(.+))?$/i,
  );
  if (removeMatch) {
    let itemTokens = (removeMatch[1] ?? '').trim().split(/\s+/).filter(Boolean);
    // Strip optional leading qty/unit in "remove 1 strip dolo"
    if (itemTokens.length > 1 && parsePositiveIntToken(itemTokens[0]) !== null) {
      itemTokens = itemTokens.slice(1);
    }
    if (
      itemTokens.length > 1 &&
      UNIT_SYNONYMS[itemTokens[0].toLowerCase()] !== undefined
    ) {
      itemTokens = itemTokens.slice(1);
    }
    const itemQuery = itemTokens.join(' ').trim();
    if (itemQuery) {
      return {
        rawTranscript,
        cleanedTranscript,
        intent: 'REMOVE_ITEM',
        qty: 1,
        unitType: 'STRIP',
        unitSpecified: false,
        query: itemQuery,
      };
    }
  }

  // 7. ADD_ITEM
  let addTokens = [...workingTokens];
  let addVerbPresent = false;
  if (
    addTokens.length > 0 &&
    /^(?:add|give|dispense|bill)$/i.test(addTokens[0])
  ) {
    addVerbPresent = true;
    addTokens = addTokens.slice(1);
  }

  let qty = 1;
  let qtyPresent = false;
  if (addTokens.length > 0) {
    const parsedQty = parsePositiveIntToken(addTokens[0]);
    if (parsedQty !== null) {
      qty = parsedQty;
      qtyPresent = true;
      addTokens = addTokens.slice(1);
    }
  }

  let unitType: UnitType = 'STRIP';
  let unitSpecified = false;
  if (addTokens.length > 0) {
    const mappedUnit = UNIT_SYNONYMS[addTokens[0].toLowerCase()];
    if (mappedUnit !== undefined) {
      unitType = mappedUnit;
      unitSpecified = true;
      addTokens = addTokens.slice(1);
    }
  }

  // Strip optional "of" connector between unit and medicine name
  if (addTokens.length > 1 && addTokens[0].toLowerCase() === 'of') {
    addTokens = addTokens.slice(1);
  }

  const query = addTokens.join(' ').trim();
  const hasAddTrigger =
    wakeWordPresent || addVerbPresent || qtyPresent || unitSpecified;

  if (hasAddTrigger && query.length > 0) {
    return {
      rawTranscript,
      cleanedTranscript,
      intent: 'ADD_ITEM',
      qty,
      unitType,
      unitSpecified,
      query,
    };
  }

  return {
    rawTranscript,
    cleanedTranscript,
    intent: 'UNKNOWN',
    qty: 1,
    unitType: 'STRIP',
    unitSpecified: false,
    query: '',
  };
}
