import type Database from 'better-sqlite3';
import type { NextFunction, Request, Response } from 'express';
import type { ApiErrorResponse, UserDto, UserRole } from '@1pill/shared';
import type { TokenService } from './tokens';

declare global {
  namespace Express {
    interface Request {
      user?: UserDto;
      authToken?: string;
    }
  }
}

interface UserRow {
  id: number;
  username: string;
  role: UserRole;
  display_name: string | null;
  is_active: number;
}

function sendUnauthorized(res: Response, message: string): void {
  const body: ApiErrorResponse = {
    error: {
      code: 'UNAUTHORIZED',
      message,
    },
  };
  res.status(401).json(body);
}

export function extractBearerToken(req: Request): string | null {
  const header = req.headers.authorization;
  if (typeof header !== 'string') {
    return null;
  }
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1].trim() : null;
}

export function createAuthMiddleware(
  tokenService: TokenService,
  db: Database.Database,
) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const token = extractBearerToken(req);
    if (!token) {
      sendUnauthorized(res, 'Missing or malformed Authorization header.');
      return;
    }

    const payload = tokenService.verifyToken(token);
    if (!payload) {
      sendUnauthorized(res, 'Invalid or expired session token.');
      return;
    }

    const userRow = db
      .prepare(
        'SELECT id, username, role, display_name, is_active FROM users WHERE id = ?',
      )
      .get(payload.sub) as UserRow | undefined;

    if (!userRow || userRow.is_active !== 1) {
      sendUnauthorized(res, 'User account is inactive or no longer exists.');
      return;
    }

    req.user = {
      id: userRow.id,
      username: userRow.username,
      role: userRow.role,
      displayName: userRow.display_name || userRow.username,
    };
    req.authToken = token;
    next();
  };
}
