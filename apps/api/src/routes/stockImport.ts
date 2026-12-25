import path from 'node:path';
import type Database from 'better-sqlite3';
import {
  Router,
  type NextFunction,
  type Request,
  type Response,
} from 'express';
import multer from 'multer';
import type {
  StockImportColumnMapping,
  StockImportConfirmItem,
  StockImportParseResponse,
} from '@1pill/shared';
import {
  AppError,
  buildStockImportPreview,
  confirmStockImport,
  detectMatchingTemplate,
  listDistributorTemplates,
  parseSpreadsheetBuffer,
  saveDistributorTemplate,
} from '../services';

const MAX_UPLOAD_BYTES = 10 * 1024 * 1024; // 10 MB

const ALLOWED_EXTENSIONS = new Set(['.csv', '.xlsx', '.xls']);
const ALLOWED_MIME_TYPES = new Set([
  'text/csv',
  'application/csv',
  'text/plain',
  'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'application/octet-stream',
]);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: MAX_UPLOAD_BYTES,
    files: 1,
  },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    const mime = (file.mimetype || '').toLowerCase();
    if (!ALLOWED_EXTENSIONS.has(ext)) {
      cb(
        new AppError(
          400,
          'UNSUPPORTED_FILE_TYPE',
          'Only .csv, .xlsx, and .xls files are supported.',
        ),
      );
      return;
    }
    if (mime && !ALLOWED_MIME_TYPES.has(mime)) {
      cb(
        new AppError(
          400,
          'UNSUPPORTED_MIME_TYPE',
          `Unsupported file MIME type: ${mime}`,
        ),
      );
      return;
    }
    cb(null, true);
  },
});

export function createStockImportRouter(
  db: Database.Database,
  dbPath: string,
  getToday: () => string,
): Router {
  const router = Router();

  router.get('/templates', (_req, res) => {
    const templates = listDistributorTemplates(db);
    res.json({ templates });
  });

  router.post('/templates', (req, res, next) => {
    try {
      const body = req.body as {
        distributorName?: string;
        fileFormat?: 'CSV' | 'XLSX' | 'TSV';
        columnMapping?: StockImportColumnMapping;
        dateFormat?: string;
      };
      const template = saveDistributorTemplate(db, {
        distributorName: String(body?.distributorName ?? ''),
        fileFormat: body?.fileFormat,
        columnMapping: body?.columnMapping ?? {},
        dateFormat: body?.dateFormat,
      });
      res.status(201).json({ template });
    } catch (err) {
      next(err);
    }
  });

  router.post(
    '/parse',
    (req: Request, res: Response, next: NextFunction) => {
      upload.single('file')(req, res, (err: unknown) => {
        if (err instanceof multer.MulterError) {
          if (err.code === 'LIMIT_FILE_SIZE') {
            next(
              new AppError(
                400,
                'FILE_TOO_LARGE',
                'Spreadsheet file exceeds the 10 MB limit.',
              ),
            );
            return;
          }
          next(new AppError(400, 'UPLOAD_ERROR', err.message));
          return;
        }
        if (err) {
          next(err);
          return;
        }
        next();
      });
    },
    (req, res, next) => {
      try {
        if (!req.file) {
          throw new AppError(400, 'MISSING_FILE', 'No spreadsheet file uploaded.');
        }

        const parsed = parseSpreadsheetBuffer(
          req.file.buffer,
          req.file.originalname,
        );
        const { matchedTemplate, suggestedMapping } = detectMatchingTemplate(
          db,
          parsed.headers,
        );

        const response: StockImportParseResponse = {
          fileName: parsed.fileName,
          fileFormat: parsed.fileFormat,
          headers: parsed.headers,
          rawRows: parsed.rawRows,
          matchedTemplate,
          suggestedMapping,
        };
        res.json(response);
      } catch (err) {
        next(err);
      }
    },
  );

  router.post('/preview', (req, res, next) => {
    try {
      const body = req.body as {
        rawRows?: Record<string, string>[];
        mapping?: StockImportColumnMapping;
      };
      if (!Array.isArray(body?.rawRows)) {
        throw new AppError(400, 'INVALID_RAW_ROWS', 'rawRows must be an array.');
      }
      const rows = buildStockImportPreview(
        db,
        body.rawRows,
        body.mapping ?? {},
        getToday,
      );
      res.json({ rows });
    } catch (err) {
      next(err);
    }
  });

  router.post('/confirm', (req, res, next) => {
    try {
      const body = req.body as {
        items?: StockImportConfirmItem[];
      };
      const result = confirmStockImport(db, dbPath, body?.items ?? []);
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  return router;
}
