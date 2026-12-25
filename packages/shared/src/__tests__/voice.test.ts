import { describe, expect, it } from 'vitest';
import {
  extractMedicineStrength,
  normalizeMedicineTerm,
  normalizeSaltComposition,
  parseVoiceTranscript,
  scoreMedicineMatch,
  stripMedicineStrength,
} from '../voice';

describe('parseVoiceTranscript & medicine matching helpers', () => {
  it('parses ADD_ITEM commands with wake words, digits, Hindi/English numbers, and unit synonyms', () => {
    expect(parseVoiceTranscript('bill add 2 strips dolo 650')).toMatchObject({
      intent: 'ADD_ITEM',
      qty: 2,
      unitType: 'STRIP',
      unitSpecified: true,
      query: 'dolo 650',
    });

    expect(parseVoiceTranscript('add 5 tablets pan d')).toMatchObject({
      intent: 'ADD_ITEM',
      qty: 5,
      unitType: 'TABLET',
      unitSpecified: true,
      query: 'pan d',
    });

    expect(parseVoiceTranscript('2 patta dolo')).toMatchObject({
      intent: 'ADD_ITEM',
      qty: 2,
      unitType: 'STRIP',
      unitSpecified: true,
      query: 'dolo',
    });

    expect(parseVoiceTranscript('ek goli azithral 500')).toMatchObject({
      intent: 'ADD_ITEM',
      qty: 1,
      unitType: 'TABLET',
      unitSpecified: true,
      query: 'azithral 500',
    });

    expect(parseVoiceTranscript('add teen cap pan-d')).toMatchObject({
      intent: 'ADD_ITEM',
      qty: 3,
      unitType: 'TABLET',
      unitSpecified: true,
      query: 'pan-d',
    });

    expect(parseVoiceTranscript('add 2 bottles benadryl syrup')).toMatchObject({
      intent: 'ADD_ITEM',
      qty: 2,
      unitType: 'UNIT',
      unitSpecified: true,
      query: 'benadryl syrup',
    });

    // Omitted unit defaults to STRIP with unitSpecified=false
    expect(parseVoiceTranscript('add dolo 650')).toMatchObject({
      intent: 'ADD_ITEM',
      qty: 1,
      unitType: 'STRIP',
      unitSpecified: false,
      query: 'dolo 650',
    });

    // Wake word "bill" alone with item
    expect(parseVoiceTranscript('bill telma 40')).toMatchObject({
      intent: 'ADD_ITEM',
      qty: 1,
      unitType: 'STRIP',
      unitSpecified: false,
      query: 'telma 40',
    });
  });

  it('parses UNDO_LAST and REMOVE_ITEM intents', () => {
    expect(parseVoiceTranscript('undo').intent).toBe('UNDO_LAST');
    expect(parseVoiceTranscript('remove last').intent).toBe('UNDO_LAST');
    expect(parseVoiceTranscript('bill undo').intent).toBe('UNDO_LAST');
    expect(parseVoiceTranscript('cancel last item').intent).toBe('UNDO_LAST');

    expect(parseVoiceTranscript('cancel dolo')).toMatchObject({
      intent: 'REMOVE_ITEM',
      query: 'dolo',
    });
    expect(parseVoiceTranscript('remove pan d')).toMatchObject({
      intent: 'REMOVE_ITEM',
      query: 'pan d',
    });
    expect(parseVoiceTranscript('bill remove 1 strip augmentin 625')).toMatchObject({
      intent: 'REMOVE_ITEM',
      query: 'augmentin 625',
    });
  });

  it('parses HOLD_BILL and RESUME_BILL intents', () => {
    expect(parseVoiceTranscript('hold bill').intent).toBe('HOLD_BILL');
    expect(parseVoiceTranscript('park bill').intent).toBe('HOLD_BILL');
    expect(parseVoiceTranscript('bill hold bill').intent).toBe('HOLD_BILL');

    expect(parseVoiceTranscript('resume bill')).toMatchObject({
      intent: 'RESUME_BILL',
      heldBillRef: null,
    });
    expect(parseVoiceTranscript('resume bill 2')).toMatchObject({
      intent: 'RESUME_BILL',
      heldBillRef: 2,
    });
    expect(parseVoiceTranscript('resume held bill two')).toMatchObject({
      intent: 'RESUME_BILL',
      heldBillRef: 2,
    });
  });

  it('parses UDHAAR_BILL and CLOSE_BILL intents', () => {
    expect(parseVoiceTranscript('udhaar Ramesh')).toMatchObject({
      intent: 'UDHAAR_BILL',
      query: 'Ramesh',
    });
    expect(parseVoiceTranscript('udhar Suresh Kumar')).toMatchObject({
      intent: 'UDHAAR_BILL',
      query: 'Suresh Kumar',
    });
    expect(parseVoiceTranscript('bill udhaar to Anita Devi')).toMatchObject({
      intent: 'UDHAAR_BILL',
      query: 'Anita Devi',
    });

    expect(parseVoiceTranscript('next bill')).toMatchObject({
      intent: 'CLOSE_BILL',
      paymentMode: 'CASH',
    });
    expect(parseVoiceTranscript('cash bill')).toMatchObject({
      intent: 'CLOSE_BILL',
      paymentMode: 'CASH',
    });
    expect(parseVoiceTranscript('upi bill')).toMatchObject({
      intent: 'CLOSE_BILL',
      paymentMode: 'UPI',
    });
  });

  it('returns UNKNOWN for empty input or unrelated background chatter', () => {
    expect(parseVoiceTranscript('').intent).toBe('UNKNOWN');
    expect(parseVoiceTranscript('   ').intent).toBe('UNKNOWN');
    expect(parseVoiceTranscript('bill').intent).toBe('UNKNOWN');
    expect(parseVoiceTranscript('add').intent).toBe('UNKNOWN');
    expect(parseVoiceTranscript('hello good morning').intent).toBe('UNKNOWN');
  });

  it('normalizes terms, extracts strengths, and scores fuzzy medicine matches while penalizing strength mismatches', () => {
    expect(normalizeMedicineTerm('Pan-D')).toBe('pan d');
    expect(normalizeSaltComposition('Paracetamol 650 mg')).toBe('paracetamol 650mg');

    expect(extractMedicineStrength('Dolo 650')).toBe('650');
    expect(extractMedicineStrength('Telma 40mg')).toBe('40');
    expect(extractMedicineStrength('Telma')).toBeNull();
    expect(extractMedicineStrength('Pan-D')).toBeNull();
    expect(stripMedicineStrength('Telma 40mg')).toBe('telma');

    expect(scoreMedicineMatch('dolo 650', 'Dolo 650')).toBe(1);
    expect(scoreMedicineMatch('dollo 650', 'Dolo 650')).toBeGreaterThan(0.8);
    expect(scoreMedicineMatch('pan d', 'Pan-D')).toBe(1);

    // Explicit wrong strength must score much lower than exact strength
    const exactTelma40 = scoreMedicineMatch('telma 40', 'Telma 40');
    const wrongTelma20 = scoreMedicineMatch('telma 20', 'Telma 40');
    expect(exactTelma40).toBe(1);
    expect(wrongTelma20).toBeLessThan(0.4);
  });
});
