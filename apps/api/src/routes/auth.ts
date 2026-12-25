import type Database from 'better-sqlite3';
import { Router, type RequestHandler } from 'express';
import type { ApiErrorResponse, UserDto, UserRole } from '@1pill/shared';
import { verifyPin, type TokenService } from '../auth';

interface UserRow {
  id: number;
  username: string;
  pin_hash: string;
  role: UserRole;
  display_name: string | null;
  is_active: number;
}

export function createAuthRouter(
  db: Database.Database,
  tokenService: TokenService,
  requireAuth: RequestHandler,
): Router {
  const router = Router();

  router.post('/login', (req, res, next) => {
    try {
      const body = (req.body ?? {}) as {
        username?: unknown;
        pin?: unknown;
      };

      if (
        body.pin === undefined ||
        body.pin === null ||
        typeof body.pin !== 'string'
      ) {
        const errBody: ApiErrorResponse = {
          error: {
            code: 'MISSING_PIN',
            message: 'PIN is required.',
          },
        };
        res.status(400).json(errBody);
        return;
      }

      if (body.pin.trim().length === 0) {
        const errBody: ApiErrorResponse = {
          error: {
            code: 'INVALID_PIN',
            message: 'Invalid username or PIN.',
          },
        };
        res.status(401).json(errBody);
        return;
      }

      const username =
        typeof body.username === 'string' && body.username.trim().length > 0
          ? body.username.trim()
          : 'admin';

      const userRow = db
        .prepare(
          `SELECT id, username, pin_hash, role, display_name, is_active
           FROM users
           WHERE username = ?`,
        )
        .get(username) as UserRow | undefined;

      if (
        !userRow ||
        userRow.is_active !== 1 ||
        !verifyPin(body.pin, userRow.pin_hash)
      ) {
        const errBody: ApiErrorResponse = {
          error: {
            code: 'INVALID_CREDENTIALS',
            message: 'Invalid username or PIN.',
          },
        };
        res.status(401).json(errBody);
        return;
      }

      const user: UserDto = {
        id: userRow.id,
        username: userRow.username,
        role: userRow.role,
        displayName: userRow.display_name || userRow.username,
      };
      const token = tokenService.issueToken(user);

      res.status(200).json({ token, user });
    } catch (err) {
      next(err);
    }
  });

  router.post('/logout', requireAuth, (req, res) => {
    if (req.authToken) {
      tokenService.revokeToken(req.authToken);
    }
    res.status(200).json({ ok: true });
  });

  router.get('/me', requireAuth, (req, res) => {
    res.status(200).json({ user: req.user });
  });

  return router;
}
