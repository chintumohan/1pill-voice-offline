import { ChildProcess, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type {
  ApiErrorResponse,
  BillWithItemsDto,
  MedicineWithStockDto,
  UserDto,
} from '@1pill/shared';
import {
  API_DIR,
  API_ENTRY,
  DEFAULT_ADMIN_PIN,
  DEFAULT_ADMIN_USERNAME,
  WEB_DIST_DIR,
} from './constants';
import { createTempDataDir, removeDirWithRetry } from './tempDir';

export interface ListeningEvent {
  event: '1pill-api-listening';
  port: number;
  host: string;
  dbPath: string;
}

export interface ApiJsonResponse<T> {
  status: number;
  ok: boolean;
  body: T;
}

export interface ApiServerOptions {
  dataDir?: string;
  keepDataDir?: boolean;
  includeWebDist?: boolean;
  extraEnv?: Record<string, string | undefined>;
  startupTimeoutMs?: number;
}

export interface ApiServerHandle {
  baseUrl: string;
  port: number;
  host: string;
  dbPath: string;
  dataDir: string;
  pid: number;
  stdoutLines: string[];
  stderrLines: string[];
  listeningEvent: ListeningEvent;
  stop: (options?: { deleteDataDir?: boolean }) => Promise<number | null>;
  request: <T = unknown>(
    apiPath: string,
    init?: RequestInit & { token?: string },
  ) => Promise<ApiJsonResponse<T>>;
  login: (
    pin?: string,
    username?: string,
  ) => Promise<ApiJsonResponse<{ token: string; user: UserDto } & ApiErrorResponse>>;
  searchMedicines: (
    token: string,
    q?: string,
    includeExpired?: boolean,
  ) => Promise<MedicineWithStockDto[]>;
  getDraft: (token: string) => Promise<BillWithItemsDto | null>;
  clearDraft: (token: string) => Promise<void>;
}

function killPidTreeWindows(pid: number): void {
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
      shell: false,
      windowsHide: true,
      stdio: 'ignore',
    });
  } else {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // Ignore if already exited
    }
  }
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForHealth(baseUrl: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/api/health`, {
        signal: AbortSignal.timeout(1000),
      });
      if (res.ok) {
        const data = (await res.json()) as { ok?: boolean };
        if (data.ok) {
          return;
        }
      }
    } catch (err) {
      lastError = err;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(
    `API /api/health did not become ready within ${timeoutMs}ms: ${String(lastError ?? 'timeout')}`,
  );
}

export async function startApiServer(
  options: ApiServerOptions = {},
): Promise<ApiServerHandle> {
  if (!fs.existsSync(API_ENTRY)) {
    throw new Error(
      `API entrypoint not built at ${API_ENTRY}. Run "npm run build -w @1pill/api" first.`,
    );
  }

  const ownedDataDir = !options.dataDir;
  const dataDir = options.dataDir ?? createTempDataDir('1pill-api-e2e-');
  fs.mkdirSync(dataDir, { recursive: true });

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_ENV: 'production',
    HOST: '127.0.0.1',
    PORT: '0',
    ONEPILL_DATA_DIR: dataDir,
    DATA_DIR: dataDir,
  };
  delete env.DB_PATH;
  delete env.ELECTRON_RUN_AS_NODE;

  if (options.includeWebDist !== false && fs.existsSync(WEB_DIST_DIR)) {
    env.WEB_DIST_DIR = WEB_DIST_DIR;
  } else {
    delete env.WEB_DIST_DIR;
  }

  if (options.extraEnv) {
    for (const [key, value] of Object.entries(options.extraEnv)) {
      if (value === undefined) {
        delete env[key];
      } else {
        env[key] = value;
      }
    }
  }

  const child: ChildProcess = spawn(process.execPath, [API_ENTRY], {
    cwd: API_DIR,
    env,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    windowsHide: true,
    shell: false,
  });

  if (!child.pid) {
    throw new Error('Failed to spawn apps/api child process.');
  }
  const pid = child.pid;
  const stdoutLines: string[] = [];
  const stderrLines: string[] = [];
  let stdoutBuffer = '';
  let stderrBuffer = '';
  let exited = false;
  let exitCode: number | null = null;

  const exitPromise = new Promise<number | null>((resolve) => {
    child.once('exit', (code) => {
      exited = true;
      exitCode = code;
      resolve(code);
    });
  });

  const startupTimeoutMs = options.startupTimeoutMs ?? 15_000;

  const listeningEvent = await new Promise<ListeningEvent>((resolve, reject) => {
    const timer = setTimeout(() => {
      killPidTreeWindows(pid);
      reject(
        new Error(
          `Timed out waiting for 1pill-api-listening after ${startupTimeoutMs}ms.\nSTDOUT:\n${stdoutLines.join('\n')}\nSTDERR:\n${stderrLines.join('\n')}`,
        ),
      );
    }, startupTimeoutMs);

    const cleanupListeners = () => {
      clearTimeout(timer);
      child.off('error', onError);
      child.off('exit', onEarlyExit);
    };

    const onError = (err: Error) => {
      cleanupListeners();
      reject(err);
    };

    const onEarlyExit = (code: number | null) => {
      cleanupListeners();
      reject(
        new Error(
          `API process exited early with code ${String(code)}.\nSTDOUT:\n${stdoutLines.join('\n')}\nSTDERR:\n${stderrLines.join('\n')}`,
        ),
      );
    };

    child.once('error', onError);
    child.once('exit', onEarlyExit);

    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBuffer += chunk.toString('utf8');
      const parts = stdoutBuffer.split(/\r?\n/);
      stdoutBuffer = parts.pop() ?? '';
      for (const rawLine of parts) {
        const line = rawLine.trim();
        if (!line) {
          continue;
        }
        stdoutLines.push(line);
        try {
          const parsed = JSON.parse(line) as Partial<ListeningEvent>;
          if (
            parsed.event === '1pill-api-listening' &&
            typeof parsed.port === 'number' &&
            parsed.port > 0
          ) {
            cleanupListeners();
            resolve({
              event: '1pill-api-listening',
              port: parsed.port,
              host: parsed.host ?? '127.0.0.1',
              dbPath:
                parsed.dbPath ?? path.join(dataDir, '1pill-pharmacy.db'),
            });
          }
        } catch {
          // Non-JSON log line
        }
      }
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      stderrBuffer += chunk.toString('utf8');
      const parts = stderrBuffer.split(/\r?\n/);
      stderrBuffer = parts.pop() ?? '';
      for (const rawLine of parts) {
        const line = rawLine.trim();
        if (line) {
          stderrLines.push(line);
        }
      }
    });
  });

  const baseUrl = `http://${listeningEvent.host}:${listeningEvent.port}`;
  await waitForHealth(baseUrl, startupTimeoutMs);

  let stopped = false;
  const stop = async (stopOpts?: { deleteDataDir?: boolean }): Promise<number | null> => {
    if (!stopped) {
      stopped = true;
      if (!exited) {
        if (child.connected) {
          try {
            child.send({ type: 'shutdown' });
          } catch {
            // Fall through to timeout/kill
          }
        }
        const exitWait = await Promise.race([
          exitPromise,
          new Promise<'timeout'>((resolve) =>
            setTimeout(() => resolve('timeout'), 3000),
          ),
        ]);
        if (exitWait === 'timeout' && !exited) {
          killPidTreeWindows(pid);
          await Promise.race([
            exitPromise,
            new Promise((resolve) => setTimeout(resolve, 1500)),
          ]);
        }
      }
    }

    const shouldDelete =
      stopOpts?.deleteDataDir ??
      (options.keepDataDir === undefined ? ownedDataDir : !options.keepDataDir);
    if (shouldDelete) {
      await removeDirWithRetry(dataDir);
    }

    return exitCode;
  };

  const request = async <T = unknown>(
    apiPath: string,
    init: RequestInit & { token?: string } = {},
  ): Promise<ApiJsonResponse<T>> => {
    const headers = new Headers(init.headers);
    if (init.token) {
      headers.set('Authorization', `Bearer ${init.token}`);
    }
    if (init.body && !headers.has('Content-Type')) {
      headers.set('Content-Type', 'application/json');
    }
    const res = await fetch(`${baseUrl}${apiPath}`, {
      ...init,
      headers,
    });
    const text = await res.text();
    let parsed: unknown = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    }
    return {
      status: res.status,
      ok: res.ok,
      body: parsed as T,
    };
  };

  const login = async (
    pin = DEFAULT_ADMIN_PIN,
    username = DEFAULT_ADMIN_USERNAME,
  ) => {
    return request<{ token: string; user: UserDto } & ApiErrorResponse>(
      '/api/auth/login',
      {
        method: 'POST',
        body: JSON.stringify({ username, pin }),
      },
    );
  };

  const searchMedicines = async (
    token: string,
    q = '',
    includeExpired = false,
  ): Promise<MedicineWithStockDto[]> => {
    const params = new URLSearchParams();
    if (q !== undefined) {
      params.set('q', q);
    }
    if (includeExpired) {
      params.set('includeExpired', 'true');
    }
    const res = await request<{ medicines: MedicineWithStockDto[] }>(
      `/api/medicines?${params.toString()}`,
      { token },
    );
    if (!res.ok) {
      throw new Error(
        `GET /api/medicines failed (${res.status}): ${JSON.stringify(res.body)}`,
      );
    }
    return res.body.medicines;
  };

  const getDraft = async (token: string): Promise<BillWithItemsDto | null> => {
    const res = await request<{ draft: BillWithItemsDto | null }>(
      '/api/bills/draft',
      { token },
    );
    if (!res.ok) {
      throw new Error(
        `GET /api/bills/draft failed (${res.status}): ${JSON.stringify(res.body)}`,
      );
    }
    return res.body.draft;
  };

  const clearDraft = async (token: string): Promise<void> => {
    const res = await request('/api/bills/draft', {
      method: 'DELETE',
      token,
    });
    if (!res.ok) {
      throw new Error(
        `DELETE /api/bills/draft failed (${res.status}): ${JSON.stringify(res.body)}`,
      );
    }
  };

  return {
    baseUrl,
    port: listeningEvent.port,
    host: listeningEvent.host,
    dbPath: listeningEvent.dbPath,
    dataDir,
    pid,
    stdoutLines,
    stderrLines,
    listeningEvent,
    stop,
    request,
    login,
    searchMedicines,
    getDraft,
    clearDraft,
  };
}
