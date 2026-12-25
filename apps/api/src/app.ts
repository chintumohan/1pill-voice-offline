import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import express, {
  type Express,
  type NextFunction,
  type Request,
  type Response,
} from 'express';
import type { ApiErrorResponse } from '@1pill/shared';
import {
  createAuthMiddleware,
  createTokenService,
  type TokenService,
} from './auth';
import { initSchema, openDatabase, seedDatabase } from './db';
import {
  createAuthRouter,
  createBillsRouter,
  createHealthRouter,
  createMedicinesRouter,
  createSettingsRouter,
  createStockImportRouter,
  createVoiceRouter,
} from './routes';
import { AppError, exportMedicineVocab, localTodayIsoDate } from './services';

export interface CreateAppOptions {
  dbPath?: string;
  webDistDir?: string;
  getToday?: () => string;
  skipSeed?: boolean;
}

export interface AppInstance {
  app: Express;
  db: Database.Database;
  dbPath: string;
  tokenService: TokenService;
  close: () => void;
}

export function createApp(options: CreateAppOptions = {}): AppInstance {
  const { db, dbPath } = openDatabase(options.dbPath);
  initSchema(db);
  if (!options.skipSeed) {
    seedDatabase(db);
  }
  if (dbPath !== ':memory:') {
    exportMedicineVocab(db, dbPath);
  }

  const getToday = options.getToday ?? localTodayIsoDate;
  const tokenService = createTokenService();
  const requireAuth = createAuthMiddleware(tokenService, db);

  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '5mb' }));

  app.use('/api/health', createHealthRouter(db, dbPath));
  app.use('/api/auth', createAuthRouter(db, tokenService, requireAuth));
  app.use('/api/medicines', requireAuth, createMedicinesRouter(db, getToday));
  app.use('/api/bills', requireAuth, createBillsRouter(db, getToday));
  app.use('/api/settings', requireAuth, createSettingsRouter(db));
  app.use(
    '/api/stock-import',
    requireAuth,
    createStockImportRouter(db, dbPath, getToday),
  );
  app.use('/api/voice', requireAuth, createVoiceRouter(db, dbPath, getToday));

  // Any unmatched /api/* route must return JSON 404 rather than SPA index.html
  app.use('/api', (_req, res) => {
    const body: ApiErrorResponse = {
      error: {
        code: 'NOT_FOUND',
        message: 'API route not found.',
      },
    };
    res.status(404).json(body);
  });

  const configuredWebDir =
    options.webDistDir?.trim() ||
    process.env.WEB_DIST_DIR?.trim() ||
    process.env.ONEPILL_WEB_DIST?.trim();

  if (configuredWebDir) {
    const resolvedWebDir = path.resolve(configuredWebDir);
    const indexHtmlPath = path.join(resolvedWebDir, 'index.html');
    if (fs.existsSync(indexHtmlPath)) {
      const cspPolicy =
        "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self' http://127.0.0.1:*; object-src 'none'; base-uri 'self'; frame-ancestors 'none'";
      app.use((req, res, next) => {
        if (!req.path.startsWith('/api')) {
          res.setHeader('Content-Security-Policy', cspPolicy);
        }
        next();
      });
      app.use(express.static(resolvedWebDir));
      app.get('*', (_req, res) => {
        res.sendFile(indexHtmlPath);
      });
    }
  }

  app.use(
    (err: unknown, _req: Request, res: Response, _next: NextFunction) => {
      if (err instanceof AppError) {
        const body: ApiErrorResponse = {
          error: {
            code: err.code,
            message: err.message,
            ...(err.details !== undefined ? { details: err.details } : {}),
          },
        };
        res.status(err.statusCode).json(body);
        return;
      }

      if (
        err instanceof SyntaxError &&
        'status' in err &&
        (err as SyntaxError & { status?: unknown }).status === 400
      ) {
        const body: ApiErrorResponse = {
          error: {
            code: 'INVALID_JSON',
            message: 'Malformed JSON request body.',
          },
        };
        res.status(400).json(body);
        return;
      }

      const body: ApiErrorResponse = {
        error: {
          code: 'INTERNAL_ERROR',
          message: 'An unexpected server error occurred.',
        },
      };
      res.status(500).json(body);
    },
  );

  return {
    app,
    db,
    dbPath,
    tokenService,
    close: () => {
      if (db.open) {
        db.close();
      }
    },
  };
}
