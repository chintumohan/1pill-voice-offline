import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import type { MedicineWithStockDto } from '@1pill/shared';
import { createApp, type AppInstance } from '../app';

const instances: AppInstance[] = [];

async function setupAuthedApp(asOfDate = '2026-12-23') {
  const instance = createApp({
    dbPath: ':memory:',
    getToday: () => asOfDate,
  });
  instances.push(instance);

  const loginRes = await request(instance.app)
    .post('/api/auth/login')
    .send({ username: 'admin', pin: '1234' });
  const token = loginRes.body.token as string;
  return { ...instance, token };
}

afterEach(() => {
  while (instances.length > 0) {
    instances.pop()!.close();
  }
});

describe('Medicine search, cut-strip pricing, FEFO selection, and billing workflows', () => {
  it('searches medicines by name, salt composition, and voice alias with reservation-aware availability', async () => {
    const { app, token } = await setupAuthedApp();

    const byName = await request(app)
      .get('/api/medicines?q=Dolo')
      .set('Authorization', `Bearer ${token}`);
    expect(byName.status).toBe(200);
    expect(byName.body.medicines).toHaveLength(1);

    const dolo = byName.body.medicines[0] as MedicineWithStockDto;
    expect(dolo.name).toBe('Dolo 650');
    expect(dolo.packSize).toBe(15);
    expect(dolo.totalAvailableUnits).toBe(210); // 45 + 165 (excludes expired 30)
    expect(dolo.fefoBatch?.batchNo).toBe('DL2600');
    expect(dolo.batches.map((b) => b.batchNo)).toEqual(['DL2600', 'DL2601']);

    const withExpired = await request(app)
      .get('/api/medicines?q=Dolo&includeExpired=true')
      .set('Authorization', `Bearer ${token}`);
    expect(withExpired.status).toBe(200);
    expect(
      (withExpired.body.medicines[0] as MedicineWithStockDto).batches.map(
        (b) => b.batchNo,
      ),
    ).toEqual(['DL2509', 'DL2600', 'DL2601']);

    const bySalt = await request(app)
      .get('/api/medicines?q=Pantoprazole')
      .set('Authorization', `Bearer ${token}`);
    expect(bySalt.status).toBe(200);
    expect(bySalt.body.medicines[0].name).toBe('Pan-D');

    const byAlias = await request(app)
      .get('/api/medicines?q=pan%20d')
      .set('Authorization', `Bearer ${token}`);
    expect(byAlias.status).toBe(200);
    expect(byAlias.body.medicines[0].name).toBe('Pan-D');
  });

  it('computes cut-strip pricing accurately across STRIP, TABLET, and UNIT for pack_size 15, 10, and 5', async () => {
    const { app, token } = await setupAuthedApp();

    const medsRes = await request(app)
      .get('/api/medicines')
      .set('Authorization', `Bearer ${token}`);
    const meds = medsRes.body.medicines as MedicineWithStockDto[];
    const panD = meds.find((m) => m.name === 'Pan-D')!;
    const augmentin = meds.find((m) => m.name === 'Augmentin 625 Duo')!;
    const azithral = meds.find((m) => m.name === 'Azithral 500')!;

    // Pan-D: 15 loose tablets @ 220.00 MRP / pack 15 -> exact 220.00
    const addPanD = await request(app)
      .post('/api/bills/draft/items')
      .set('Authorization', `Bearer ${token}`)
      .send({ medicineId: panD.id, qty: 15, unitType: 'TABLET' });
    expect(addPanD.status).toBe(201);
    expect(addPanD.body.addedItems[0]).toMatchObject({
      batchNo: 'PD2612',
      requestedQty: 15,
      qtyUnits: 15,
      unitType: 'TABLET',
      unitPrice: 14.67,
      lineTotal: 220.0,
    });

    // Augmentin: 3 UNITs on earliest batch AG790 (MRP 215.00, pack 10) -> 64.50
    const addAugUnit = await request(app)
      .post('/api/bills/draft/items')
      .set('Authorization', `Bearer ${token}`)
      .send({ medicineId: augmentin.id, qty: 3, unitType: 'UNIT' });
    expect(addAugUnit.status).toBe(201);
    expect(addAugUnit.body.addedItems[0]).toMatchObject({
      batchNo: 'AG790',
      requestedQty: 3,
      qtyUnits: 3,
      unitType: 'UNIT',
      unitPrice: 21.5,
      lineTotal: 64.5,
    });

    // Azithral 500: 2 STRIPs (pack 5, MRP 131.50) -> qtyUnits 10, lineTotal 263.00
    const addAzith = await request(app)
      .post('/api/bills/draft/items')
      .set('Authorization', `Bearer ${token}`)
      .send({ medicineId: azithral.id, qty: 2, unitType: 'STRIP' });
    expect(addAzith.status).toBe(201);
    expect(addAzith.body.addedItems[0]).toMatchObject({
      batchNo: 'AZ2604',
      requestedQty: 2,
      qtyUnits: 10,
      unitType: 'STRIP',
      unitPrice: 131.5,
      lineTotal: 263.0,
    });

    expect(addAzith.body.draft.totalAmount).toBe(547.5);
    expect(
      Number(
        (
          addAzith.body.draft.subtotalAmount + addAzith.body.draft.taxAmount
        ).toFixed(2),
      ),
    ).toBe(547.5);

    // Invalid inputs return 400
    const badQty = await request(app)
      .post('/api/bills/draft/items')
      .set('Authorization', `Bearer ${token}`)
      .send({ medicineId: panD.id, qty: 0, unitType: 'TABLET' });
    expect(badQty.status).toBe(400);

    const badUnit = await request(app)
      .post('/api/bills/draft/items')
      .set('Authorization', `Bearer ${token}`)
      .send({ medicineId: panD.id, qty: 1, unitType: 'BOX' });
    expect(badUnit.status).toBe(400);
  });

  it('enforces FEFO batch selection, reservation accounting, split option, and 409 conflict codes', async () => {
    const { app, token } = await setupAuthedApp();

    const medsRes = await request(app)
      .get('/api/medicines?q=Dolo')
      .set('Authorization', `Bearer ${token}`);
    const dolo = medsRes.body.medicines[0] as MedicineWithStockDto;

    // Request 30 units (2 strips) -> picks earliest non-expired DL2600 (45 units)
    const add1 = await request(app)
      .post('/api/bills/draft/items')
      .set('Authorization', `Bearer ${token}`)
      .send({ medicineId: dolo.id, qty: 2, unitType: 'STRIP' });
    expect(add1.status).toBe(201);
    expect(add1.body.addedItems[0].batchNo).toBe('DL2600');

    // Verify search now reflects 30 reserved units (DL2600 available = 15)
    const afterAdd1 = await request(app)
      .get(`/api/medicines/${dolo.id}`)
      .set('Authorization', `Bearer ${token}`);
    expect(afterAdd1.body.medicine.totalAvailableUnits).toBe(180);
    const dl2600 = afterAdd1.body.medicine.batches.find(
      (b: { batchNo: string }) => b.batchNo === 'DL2600',
    );
    expect(dl2600.reservedUnits).toBe(30);
    expect(dl2600.availableUnits).toBe(15);

    // Request 20 tablets -> DL2600 only has 15 remaining, so FEFO skips to DL2601!
    const add2 = await request(app)
      .post('/api/bills/draft/items')
      .set('Authorization', `Bearer ${token}`)
      .send({ medicineId: dolo.id, qty: 20, unitType: 'TABLET' });
    expect(add2.status).toBe(201);
    expect(add2.body.addedItems[0].batchNo).toBe('DL2601');

    // Clear draft and test 60 units in single request -> skips DL2600 (45) to DL2601 (165)
    await request(app)
      .delete('/api/bills/draft')
      .set('Authorization', `Bearer ${token}`);

    const add60 = await request(app)
      .post('/api/bills/draft/items')
      .set('Authorization', `Bearer ${token}`)
      .send({ medicineId: dolo.id, qty: 4, unitType: 'STRIP' });
    expect(add60.status).toBe(201);
    expect(add60.body.addedItems[0].batchNo).toBe('DL2601');

    // Clear draft and test 200 units (45 + 165 = 210 total) -> 409 INSUFFICIENT_SINGLE_BATCH_STOCK without allowSplit
    await request(app)
      .delete('/api/bills/draft')
      .set('Authorization', `Bearer ${token}`);

    const noSplit = await request(app)
      .post('/api/bills/draft/items')
      .set('Authorization', `Bearer ${token}`)
      .send({ medicineId: dolo.id, qty: 200, unitType: 'TABLET' });
    expect(noSplit.status).toBe(409);
    expect(noSplit.body.error.code).toBe('INSUFFICIENT_SINGLE_BATCH_STOCK');

    // With allowSplit: true -> allocates 45 from DL2600 and 155 from DL2601
    const withSplit = await request(app)
      .post('/api/bills/draft/items')
      .set('Authorization', `Bearer ${token}`)
      .send({
        medicineId: dolo.id,
        qty: 200,
        unitType: 'TABLET',
        allowSplit: true,
      });
    expect(withSplit.status).toBe(201);
    expect(withSplit.body.addedItems).toHaveLength(2);
    expect(withSplit.body.addedItems[0]).toMatchObject({
      batchNo: 'DL2600',
      qtyUnits: 45,
    });
    expect(withSplit.body.addedItems[1]).toMatchObject({
      batchNo: 'DL2601',
      qtyUnits: 155,
    });

    // Requesting > total available returns 409 INSUFFICIENT_STOCK
    await request(app)
      .delete('/api/bills/draft')
      .set('Authorization', `Bearer ${token}`);

    const tooMuch = await request(app)
      .post('/api/bills/draft/items')
      .set('Authorization', `Bearer ${token}`)
      .send({ medicineId: dolo.id, qty: 500, unitType: 'TABLET' });
    expect(tooMuch.status).toBe(409);
    expect(tooMuch.body.error.code).toBe('INSUFFICIENT_STOCK');
  });

  it('returns 409 NO_VALID_BATCH when all batches are expired', async () => {
    const { app, token } = await setupAuthedApp('2030-01-01');

    const medsRes = await request(app)
      .get('/api/medicines?q=Dolo')
      .set('Authorization', `Bearer ${token}`);
    const dolo = medsRes.body.medicines[0] as MedicineWithStockDto;
    expect(dolo.totalAvailableUnits).toBe(0);
    expect(dolo.fefoBatch).toBeNull();

    const res = await request(app)
      .post('/api/bills/draft/items')
      .set('Authorization', `Bearer ${token}`)
      .send({ medicineId: dolo.id, qty: 1, unitType: 'TABLET' });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('NO_VALID_BATCH');
  });

  it('supports hold, resume, and finalize (deducting stock and recording khata ledger for UDHAAR)', async () => {
    const { app, db, token } = await setupAuthedApp();

    const medsRes = await request(app)
      .get('/api/medicines?q=Dolo')
      .set('Authorization', `Bearer ${token}`);
    const dolo = medsRes.body.medicines[0] as MedicineWithStockDto;

    await request(app)
      .post('/api/bills/draft/items')
      .set('Authorization', `Bearer ${token}`)
      .send({ medicineId: dolo.id, qty: 2, unitType: 'STRIP' });

    const holdRes = await request(app)
      .post('/api/bills/draft/hold')
      .set('Authorization', `Bearer ${token}`);
    expect(holdRes.status).toBe(200);
    expect(holdRes.body.bill.status).toBe('HELD');
    const heldId = holdRes.body.bill.id as number;

    const draftAfterHold = await request(app)
      .get('/api/bills/draft')
      .set('Authorization', `Bearer ${token}`);
    expect(draftAfterHold.body.draft).toBeNull();

    const resumeRes = await request(app)
      .post(`/api/bills/${heldId}/resume`)
      .set('Authorization', `Bearer ${token}`);
    expect(resumeRes.status).toBe(200);
    expect(resumeRes.body.draft.status).toBe('DRAFT');
    expect(resumeRes.body.draft.items).toHaveLength(1);

    // Create customer for UDHAAR test
    const custInsert = db
      .prepare(
        "INSERT INTO customers_khata (name, phone, credit_limit, current_balance) VALUES ('Ramesh', '9876543210', 5000, 100)",
      )
      .run();
    const customerId = Number(custInsert.lastInsertRowid);

    const finalizeRes = await request(app)
      .post('/api/bills/draft/finalize')
      .set('Authorization', `Bearer ${token}`)
      .send({ status: 'UDHAAR', customerId });
    expect(finalizeRes.status).toBe(200);
    expect(finalizeRes.body.bill.status).toBe('UDHAAR');
    expect(finalizeRes.body.bill.billNumber).toMatch(/^INV-20261223-\d{4}$/);
    expect(finalizeRes.body.bill.totalAmount).toBe(67.2);

    // Physical stock deducted: DL2600 had 45, 30 sold -> 15 left
    const batchRow = db
      .prepare("SELECT qty_units FROM batches WHERE batch_no = 'DL2600'")
      .get() as { qty_units: number };
    expect(batchRow.qty_units).toBe(15);

    const custRow = db
      .prepare('SELECT current_balance FROM customers_khata WHERE id = ?')
      .get(customerId) as { current_balance: number };
    expect(custRow.current_balance).toBe(167.2);

    const billsList = await request(app)
      .get('/api/bills?status=UDHAAR')
      .set('Authorization', `Bearer ${token}`);
    expect(billsList.status).toBe(200);
    expect(billsList.body.bills).toHaveLength(1);
  });

  it('supports draft metadata updates, PAID finalization with discount, GET /api/bills/:id, and GET /api/settings', async () => {
    const { app, token } = await setupAuthedApp();

    const settingsRes = await request(app)
      .get('/api/settings')
      .set('Authorization', `Bearer ${token}`);
    expect(settingsRes.status).toBe(200);
    expect(settingsRes.body.settings).toMatchObject({
      store_name: '1Pill Pharmacy',
      currency: 'INR',
      bill_prefix: 'INV',
      seed_v1_completed: true,
    });

    const medsRes = await request(app)
      .get('/api/medicines?q=Pan-D')
      .set('Authorization', `Bearer ${token}`);
    const panD = medsRes.body.medicines[0] as MedicineWithStockDto;

    await request(app)
      .post('/api/bills/draft/items')
      .set('Authorization', `Bearer ${token}`)
      .send({ medicineId: panD.id, qty: 1, unitType: 'STRIP' });

    const patchMeta = await request(app)
      .patch('/api/bills/draft')
      .set('Authorization', `Bearer ${token}`)
      .send({
        discountAmount: 20,
        customerName: 'Walk-in Patient',
        notes: 'Evening shift',
      });
    expect(patchMeta.status).toBe(200);
    expect(patchMeta.body.draft.discountAmount).toBe(20);
    expect(patchMeta.body.draft.totalAmount).toBe(200);
    expect(patchMeta.body.draft.customerName).toBe('Walk-in Patient');

    const paidRes = await request(app)
      .post('/api/bills/draft/finalize')
      .set('Authorization', `Bearer ${token}`)
      .send({ status: 'PAID', paymentMode: 'UPI' });
    expect(paidRes.status).toBe(200);
    expect(paidRes.body.bill.status).toBe('PAID');
    expect(paidRes.body.bill.paymentMode).toBe('UPI');
    expect(paidRes.body.bill.totalAmount).toBe(200);

    const byIdRes = await request(app)
      .get(`/api/bills/${paidRes.body.bill.id}`)
      .set('Authorization', `Bearer ${token}`);
    expect(byIdRes.status).toBe(200);
    expect(byIdRes.body.bill.billNumber).toBe(paidRes.body.bill.billNumber);
  });
});
