import type Database from 'better-sqlite3';
import { Router } from 'express';
import {
  AppError,
  addItemToDraft,
  createOrGetDraftBill,
  deleteDraft,
  deleteDraftItem,
  finalizeDraft,
  getBillById,
  getDraftBill,
  holdDraft,
  listBills,
  localTodayIsoDate,
  resumeHeldBill,
  updateDraftItem,
  updateDraftMetadata,
} from '../services';

function parseRouteId(rawId: string, name: string): number {
  const id = Number(rawId);
  if (!Number.isInteger(id) || id < 1) {
    throw new AppError(400, 'INVALID_INPUT', `Invalid ${name}.`);
  }
  return id;
}

export function createBillsRouter(
  db: Database.Database,
  getToday: () => string = localTodayIsoDate,
): Router {
  const router = Router();

  router.get('/draft', (_req, res, next) => {
    try {
      const draft = getDraftBill(db);
      res.status(200).json({ draft });
    } catch (err) {
      next(err);
    }
  });

  router.post('/draft', (req, res, next) => {
    try {
      const userId = req.user!.id;
      const { draft, created } = createOrGetDraftBill(db, userId);
      res.status(created ? 201 : 200).json({ draft });
    } catch (err) {
      next(err);
    }
  });

  router.post('/draft/items', (req, res, next) => {
    try {
      const userId = req.user!.id;
      const body = (req.body ?? {}) as Record<string, unknown>;
      const result = addItemToDraft(
        db,
        userId,
        {
          medicineId: body.medicineId,
          qty: body.qty,
          unitType: body.unitType,
          batchId: body.batchId,
          allowSplit: body.allowSplit,
          voiceSpokenText: body.voiceSpokenText,
        },
        getToday(),
      );
      res.status(201).json(result);
    } catch (err) {
      next(err);
    }
  });

  router.patch('/draft/items/:itemId', (req, res, next) => {
    try {
      const itemId = parseRouteId(req.params.itemId, 'itemId');
      const body = (req.body ?? {}) as Record<string, unknown>;
      const draft = updateDraftItem(
        db,
        itemId,
        {
          qty: body.qty,
          unitType: body.unitType,
        },
        getToday(),
      );
      res.status(200).json({ draft });
    } catch (err) {
      next(err);
    }
  });

  router.delete('/draft/items/:itemId', (req, res, next) => {
    try {
      const itemId = parseRouteId(req.params.itemId, 'itemId');
      const draft = deleteDraftItem(db, itemId);
      res.status(200).json({ draft });
    } catch (err) {
      next(err);
    }
  });

  router.patch('/draft', (req, res, next) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const draft = updateDraftMetadata(db, {
        discountAmount: body.discountAmount,
        customerName: body.customerName,
        customerPhone: body.customerPhone,
        customerId: body.customerId,
        notes: body.notes,
      });
      res.status(200).json({ draft });
    } catch (err) {
      next(err);
    }
  });

  router.delete('/draft', (_req, res, next) => {
    try {
      deleteDraft(db);
      res.status(200).json({ ok: true, draft: null });
    } catch (err) {
      next(err);
    }
  });

  router.post('/draft/hold', (_req, res, next) => {
    try {
      const bill = holdDraft(db);
      res.status(200).json({ bill });
    } catch (err) {
      next(err);
    }
  });

  router.post('/draft/finalize', (req, res, next) => {
    try {
      const userId = req.user!.id;
      const body = (req.body ?? {}) as Record<string, unknown>;
      const bill = finalizeDraft(
        db,
        userId,
        {
          status: body.status,
          paymentMode: body.paymentMode,
          customerId: body.customerId,
          discountAmount: body.discountAmount,
        },
        getToday(),
      );
      res.status(200).json({ bill });
    } catch (err) {
      next(err);
    }
  });

  router.get('/', (req, res, next) => {
    try {
      const status =
        typeof req.query.status === 'string' ? req.query.status : undefined;
      const rawLimit =
        typeof req.query.limit === 'string'
          ? Number(req.query.limit)
          : undefined;
      const limit =
        rawLimit !== undefined && Number.isInteger(rawLimit)
          ? rawLimit
          : undefined;
      const bills = listBills(db, { status, limit });
      res.status(200).json({ bills });
    } catch (err) {
      next(err);
    }
  });

  router.get('/:id', (req, res, next) => {
    try {
      const billId = parseRouteId(req.params.id, 'billId');
      const bill = getBillById(db, billId);
      if (!bill) {
        throw new AppError(404, 'BILL_NOT_FOUND', `Bill ${billId} was not found.`);
      }
      res.status(200).json({ bill });
    } catch (err) {
      next(err);
    }
  });

  router.post('/:id/resume', (req, res, next) => {
    try {
      const billId = parseRouteId(req.params.id, 'billId');
      const draft = resumeHeldBill(db, billId);
      res.status(200).json({ draft });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
