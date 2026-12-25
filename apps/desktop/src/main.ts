import { execFile, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { builtinModules, createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { app, BrowserWindow, ipcMain, session } from 'electron';

if (typeof (process as unknown as { getBuiltinModule?: unknown }).getBuiltinModule !== 'function') {
  // Node 20.9.0 in Electron 29 lacks process.getBuiltinModule (added in Node 20.16),
  // which @playwright/test@1.66.1 evaluates in main process during _electron.launch().
  const nodeRequire = createRequire(__filename);
  (process as unknown as { getBuiltinModule: (id: string) => unknown }).getBuiltinModule = (
    id: string,
  ) => {
    const normalized = id.startsWith('node:') ? id.slice(5) : id;
    return builtinModules.includes(normalized) ? nodeRequire(`node:${normalized}`) : undefined;
  };
}

interface ApiListeningEvent {
  event: string;
  port: number;
  host?: string;
  dbPath?: string;
}

type VoiceWorkerStatus = 'starting' | 'online' | 'unavailable' | 'offline';

interface VoiceWorkerPaths {
  pythonExe: string;
  workerDir: string;
}

const STARTUP_TIMEOUT_MS = 15_000;
const HEALTH_POLL_INTERVAL_MS = 100;
const HEALTH_REQUEST_TIMEOUT_MS = 500;
const SHUTDOWN_GRACE_MS = 2_000;
const VOICE_SHUTDOWN_GRACE_MS = 900;
const SMOKE_STEP_TIMEOUT_MS = 10_000;

const isSmokeTest =
  process.env.ONEPILL_SMOKE_TEST === '1' ||
  process.argv.includes('--smoke-test');

let mainWindow: BrowserWindow | null = null;
let apiChild: ChildProcess | null = null;
let apiPort = 0;
let apiOnline = false;
let voiceChild: ChildProcess | null = null;
let voicePort = 0;
let voiceWorkerUrl: string | null = null;
let voiceWorkerStatus: VoiceWorkerStatus = 'unavailable';
let activeDataDir = '';
let ownedSmokeDataDir: string | null = null;
let isQuitting = false;
let cleanupCompleted = false;
let stopPromise: Promise<void> | null = null;
let stopVoicePromise: Promise<void> | null = null;

function resolveDataDir(): string {
  const explicit =
    process.env.ONEPILL_DATA_DIR?.trim() || process.env.DATA_DIR?.trim();
  if (explicit) {
    const resolved = path.resolve(explicit);
    fs.mkdirSync(resolved, { recursive: true });
    return resolved;
  }

  if (isSmokeTest) {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), '1pill-smoke-'));
    ownedSmokeDataDir = tempDir;
    return tempDir;
  }

  const userDataDir = app.getPath('userData');
  fs.mkdirSync(userDataDir, { recursive: true });
  return userDataDir;
}

function cleanupSmokeDataDir(): void {
  if (!ownedSmokeDataDir) {
    return;
  }
  const target = ownedSmokeDataDir;
  ownedSmokeDataDir = null;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      if (fs.existsSync(target)) {
        fs.rmSync(target, { recursive: true, force: true });
      }
      return;
    } catch {
      // Brief busy-wait fallback for Windows file lock release
      const start = Date.now();
      while (Date.now() - start < 100) {
        // spin briefly
      }
    }
  }
}

function taskkillTree(pid: number): Promise<void> {
  return new Promise((resolve) => {
    if (process.platform !== 'win32' || !Number.isFinite(pid) || pid <= 0) {
      resolve();
      return;
    }
    execFile(
      'taskkill',
      ['/PID', String(pid), '/T', '/F'],
      { windowsHide: true },
      () => {
        resolve();
      },
    );
  });
}

function isChildAlive(child: ChildProcess | null): child is ChildProcess {
  return Boolean(
    child && child.exitCode === null && child.signalCode === null && !child.killed,
  );
}

function findFreeLocalhostPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((closeErr) => {
        if (closeErr) {
          reject(closeErr);
        } else if (port > 0) {
          resolve(port);
        } else {
          reject(new Error('Failed to reserve localhost port for voice worker.'));
        }
      });
    });
  });
}

function resolveVoiceWorkerPaths(): VoiceWorkerPaths | null {
  if (process.env.ONEPILL_DISABLE_VOICE_WORKER === '1') {
    return null;
  }

  const defaultWorkerDir = app.isPackaged
    ? path.join(process.resourcesPath, 'voice-worker')
    : path.resolve(__dirname, '../../../services/voice-worker');

  const workerDir = path.resolve(
    process.env.ONEPILL_VOICE_WORKER_DIR?.trim() || defaultWorkerDir,
  );

  const defaultPythonExe = app.isPackaged
    ? path.join(app.getPath('userData'), 'voice-venv', 'Scripts', 'python.exe')
    : path.resolve(__dirname, '../../../services/voice-worker/.venv/Scripts/python.exe');

  const pythonExe = path.resolve(
    process.env.ONEPILL_VOICE_PYTHON?.trim() || defaultPythonExe,
  );

  if (
    !fs.existsSync(pythonExe) ||
    !fs.existsSync(workerDir) ||
    !fs.existsSync(path.join(workerDir, 'app', 'main.py'))
  ) {
    return null;
  }

  return { pythonExe, workerDir };
}

function notifyVoiceStatus(extra?: { code?: number | null; signal?: string | null }): void {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('desktop:voice-status', {
      status: voiceWorkerStatus,
      url: voiceWorkerUrl,
      ...extra,
    });
  }
}

function requestVoiceHttpShutdown(port: number): Promise<void> {
  return new Promise((resolve) => {
    if (port <= 0) {
      resolve();
      return;
    }
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: '/shutdown',
        method: 'POST',
        timeout: 450,
      },
      (res) => {
        res.resume();
        res.on('end', resolve);
      },
    );
    req.on('timeout', () => {
      req.destroy();
      resolve();
    });
    req.on('error', () => {
      resolve();
    });
    req.end();
  });
}

function startVoiceWorkerNonBlocking(
  paths: VoiceWorkerPaths,
  dataDir: string,
  boundApiPort: number,
  reservedPort: number,
): void {
  voicePort = reservedPort;
  voiceWorkerUrl = `http://127.0.0.1:${reservedPort}`;
  voiceWorkerStatus = 'starting';
  notifyVoiceStatus();

  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    HOST: '127.0.0.1',
    PORT: String(reservedPort),
    ONEPILL_DATA_DIR: dataDir,
    ONEPILL_API_BASE_URL: `http://127.0.0.1:${boundApiPort}`,
    PYTHONUNBUFFERED: '1',
  };
  delete childEnv.ELECTRON_RUN_AS_NODE;

  try {
    const child = spawn(paths.pythonExe, ['-m', 'app.main'], {
      cwd: paths.workerDir,
      env: childEnv,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    voiceChild = child;

    let stdoutBuffer = '';
    if (child.stdout) {
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        stdoutBuffer += chunk;
        const lines = stdoutBuffer.split(/\r?\n/);
        stdoutBuffer = lines.pop() ?? '';
        for (const rawLine of lines) {
          const line = rawLine.trim();
          if (!line) continue;
          try {
            const parsed = JSON.parse(line) as Partial<ApiListeningEvent>;
            if (
              parsed.event === '1pill-voice-listening' &&
              typeof parsed.port === 'number' &&
              parsed.port > 0
            ) {
              voicePort = parsed.port;
              voiceWorkerUrl = `http://127.0.0.1:${parsed.port}`;
              voiceWorkerStatus = 'online';
              notifyVoiceStatus();
            }
          } catch {
            // Ignore non-JSON stdout lines
          }
        }
      });
    }

    if (child.stderr) {
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', () => {
        // Drain stderr so child never blocks on pipe buffer
      });
    }

    child.on('error', (err) => {
      voiceChild = null;
      if (!isQuitting) {
        console.warn('[desktop] Voice worker spawn failed; continuing without voice:', err.message);
        voiceWorkerStatus = 'offline';
        notifyVoiceStatus();
      }
    });

    child.on('exit', (code, signal) => {
      if (voiceChild === child) {
        voiceChild = null;
      }
      if (!isQuitting) {
        if (code !== 0 && code !== null) {
          console.warn(
            `[desktop] Voice worker exited unexpectedly (code=${code}, signal=${signal}); continuing without voice.`,
          );
        }
        voiceWorkerStatus = 'offline';
        notifyVoiceStatus({ code, signal });
      }
    });
  } catch (err) {
    voiceChild = null;
    voiceWorkerStatus = 'offline';
    console.warn(
      '[desktop] Unable to launch voice worker; continuing without voice:',
      err instanceof Error ? err.message : String(err),
    );
    notifyVoiceStatus();
  }
}

async function stopVoiceWorker(): Promise<void> {
  if (stopVoicePromise) {
    return stopVoicePromise;
  }

  stopVoicePromise = (async () => {
    const child = voiceChild;
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      voiceChild = null;
      return;
    }

    const pid = child.pid;
    const wasOnline = voiceWorkerStatus === 'online' && voicePort > 0;
    const graceMs = wasOnline ? VOICE_SHUTDOWN_GRACE_MS : 150;

    if (wasOnline) {
      void requestVoiceHttpShutdown(voicePort);
    }

    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(graceTimer);
        child.off('exit', onExit);
        voiceChild = null;
        resolve();
      };

      const onExit = () => {
        finish();
      };

      const graceTimer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          // ignore if already dead
        }
        if (pid) {
          void taskkillTree(pid).finally(finish);
        } else {
          finish();
        }
      }, graceMs);

      child.once('exit', onExit);
    });
  })();

  return stopVoicePromise;
}

async function stopApiServer(): Promise<void> {
  if (stopPromise) {
    return stopPromise;
  }

  stopPromise = (async () => {
    const child = apiChild;
    if (!child || child.exitCode !== null || child.signalCode !== null) {
      apiChild = null;
      return;
    }

    const pid = child.pid;

    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(graceTimer);
        child.off('exit', onExit);
        apiChild = null;
        resolve();
      };

      const onExit = () => {
        finish();
      };

      const graceTimer = setTimeout(() => {
        try {
          child.kill();
        } catch {
          // ignore if already dead
        }
        if (pid) {
          void taskkillTree(pid).finally(finish);
        } else {
          finish();
        }
      }, SHUTDOWN_GRACE_MS);

      child.once('exit', onExit);

      if (child.connected) {
        try {
          child.send({ type: 'shutdown' });
        } catch {
          try {
            child.kill();
          } catch {
            // ignore
          }
        }
      } else {
        try {
          child.kill();
        } catch {
          // ignore
        }
      }
    });
  })();

  return stopPromise;
}

async function shutdownAndExit(exitCode: number): Promise<void> {
  isQuitting = true;
  try {
    await Promise.all([stopApiServer(), stopVoiceWorker()]);
  } finally {
    cleanupSmokeDataDir();
    cleanupCompleted = true;
    app.exit(exitCode);
  }
}

function checkHealthOnce(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const req = http.get(
      {
        hostname: '127.0.0.1',
        port,
        path: '/api/health',
        timeout: HEALTH_REQUEST_TIMEOUT_MS,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          if (res.statusCode !== 200) {
            resolve(false);
            return;
          }
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
              ok?: unknown;
            };
            resolve(parsed.ok === true);
          } catch {
            resolve(false);
          }
        });
      },
    );

    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });

    req.on('error', () => {
      resolve(false);
    });
  });
}

async function waitForApiHealth(
  port: number,
  child: ChildProcess,
  deadlineMs: number,
): Promise<void> {
  while (Date.now() < deadlineMs) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(
        `API process exited prematurely while polling /api/health (code=${child.exitCode}, signal=${child.signalCode}).`,
      );
    }
    const ok = await checkHealthOnce(port);
    if (ok) {
      return;
    }
    await new Promise((r) => setTimeout(r, HEALTH_POLL_INTERVAL_MS));
  }

  throw new Error(
    `Timed out after ${STARTUP_TIMEOUT_MS}ms waiting for GET http://127.0.0.1:${port}/api/health to return 200 OK.`,
  );
}

async function startApiServer(
  dataDir: string,
  configuredVoiceWorkerUrl?: string | null,
): Promise<number> {
  const usePackagedElectronNode =
    app.isPackaged && !process.env.ONEPILL_NODE_PATH?.trim();
  const nodeExe = usePackagedElectronNode
    ? process.execPath
    : process.env.ONEPILL_NODE_PATH?.trim() || 'node';
  const apiEntry = path.resolve(
    process.env.ONEPILL_API_ENTRY?.trim() ||
      (app.isPackaged
        ? path.join(process.resourcesPath, 'api', 'dist', 'index.js')
        : path.resolve(__dirname, '../../api/dist/index.js')),
  );
  const webDistDir = path.resolve(
    process.env.WEB_DIST_DIR?.trim() ||
      (app.isPackaged
        ? path.join(process.resourcesPath, 'web', 'dist')
        : path.resolve(__dirname, '../../web/dist')),
  );

  if (!fs.existsSync(apiEntry)) {
    throw new Error(
      `API entrypoint not found at ${apiEntry}. Run "npm run build" first.`,
    );
  }

  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    HOST: '127.0.0.1',
    PORT: process.env.ONEPILL_API_PORT?.trim() || '0',
    ONEPILL_DATA_DIR: dataDir,
    DB_PATH:
      process.env.DB_PATH?.trim() || path.join(dataDir, '1pill-pharmacy.db'),
    WEB_DIST_DIR: webDistDir,
  };
  if (configuredVoiceWorkerUrl) {
    childEnv.ONEPILL_VOICE_WORKER_URL = configuredVoiceWorkerUrl;
  } else {
    delete childEnv.ONEPILL_VOICE_WORKER_URL;
  }
  if (usePackagedElectronNode) {
    childEnv.ELECTRON_RUN_AS_NODE = '1';
  } else {
    delete childEnv.ELECTRON_RUN_AS_NODE;
  }

  const child = spawn(nodeExe, [apiEntry], {
    cwd: path.resolve(path.dirname(apiEntry), '..'),
    env: childEnv,
    shell: false,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });

  apiChild = child;

  const stderrLines: string[] = [];
  if (child.stderr) {
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderrLines.push(chunk);
    });
  }

  const deadlineMs = Date.now() + STARTUP_TIMEOUT_MS;

  const listeningPort = await new Promise<number>((resolve, reject) => {
    let settled = false;
    let stdoutBuffer = '';

    const fail = (err: Error) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      child.off('error', onError);
      child.off('exit', onExit);
      child.stdout?.off('data', onStdoutData);
      reject(err);
    };

    const succeed = (port: number) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      child.off('error', onError);
      child.off('exit', onExit);
      child.stdout?.off('data', onStdoutData);
      resolve(port);
    };

    const timer = setTimeout(() => {
      const stderrText = stderrLines.join('').trim();
      fail(
        new Error(
          `Timed out waiting for API listening event.${stderrText ? ` Stderr: ${stderrText}` : ''}`,
        ),
      );
    }, STARTUP_TIMEOUT_MS);

    const onError = (err: Error) => {
      fail(new Error(`Failed to spawn API process (${nodeExe}): ${err.message}`));
    };

    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      const stderrText = stderrLines.join('').trim();
      fail(
        new Error(
          `API process exited before ready (code=${code}, signal=${signal}).${stderrText ? ` Stderr: ${stderrText}` : ''}`,
        ),
      );
    };

    const onStdoutData = (chunk: string) => {
      stdoutBuffer += chunk;
      const lines = stdoutBuffer.split(/\r?\n/);
      stdoutBuffer = lines.pop() ?? '';

      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) {
          continue;
        }
        try {
          const parsed = JSON.parse(line) as Partial<ApiListeningEvent>;
          if (
            parsed.event === '1pill-api-listening' &&
            typeof parsed.port === 'number' &&
            parsed.port > 0
          ) {
            succeed(parsed.port);
            return;
          }
        } catch {
          // Ignore non-JSON stdout lines
        }
      }
    };

    child.once('error', onError);
    child.once('exit', onExit);
    if (child.stdout) {
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', onStdoutData);
    }
  });

  child.on('exit', (code, signal) => {
    apiOnline = false;
    if (!isQuitting) {
      if (code !== 0) {
        console.error(
          `[desktop] API child exited unexpectedly (code=${code}, signal=${signal})`,
        );
      }
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('desktop:api-status', {
          status: 'offline',
          code,
          signal,
        });
      }
    }
  });

  await waitForApiHealth(listeningPort, child, deadlineMs);
  apiOnline = true;
  return listeningPort;
}

function createMainWindow(targetUrl: string): BrowserWindow {
  const allowedOrigin = new URL(targetUrl).origin;
  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 1024,
    minHeight: 680,
    show: process.env.ONEPILL_HEADLESS !== '1',
    autoHideMenuBar: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      preload: path.join(__dirname, 'preload.js'),
    },
  });

  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event, navigationUrl) => {
    try {
      if (new URL(navigationUrl).origin !== allowedOrigin) {
        event.preventDefault();
      }
    } catch {
      event.preventDefault();
    }
  });

  win.on('closed', () => {
    if (mainWindow === win) {
      mainWindow = null;
    }
  });

  return win;
}

async function waitForRendererCondition<T>(
  win: BrowserWindow,
  script: string,
  timeoutMs: number,
  description: string,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (win.isDestroyed()) {
      throw new Error(`BrowserWindow destroyed while waiting for: ${description}`);
    }
    const result = (await win.webContents.executeJavaScript(script, true)) as T | null;
    if (result) {
      return result;
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Smoke test timeout (${timeoutMs}ms): ${description}`);
}

async function runSmokeTest(win: BrowserWindow, port: number): Promise<void> {
  const healthy = await checkHealthOnce(port);
  if (!healthy) {
    throw new Error(`GET http://127.0.0.1:${port}/api/health did not return 200 OK`);
  }

  await waitForRendererCondition<boolean>(
    win,
    `Boolean(document.querySelector('[data-testid="pin-login-screen"]') && document.querySelector('[data-testid="login-pin-input"]') && document.querySelector('[data-testid="login-submit-button"]'))`,
    SMOKE_STEP_TIMEOUT_MS,
    'PIN login screen to render',
  );

  await win.webContents.executeJavaScript(
    `(() => {
      const input = document.querySelector('[data-testid="login-pin-input"]');
      if (!input) return false;
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
      if (!setter) return false;
      setter.call(input, '1234');
      input.dispatchEvent(new Event('input', { bubbles: true }));
      return true;
    })()`,
    true,
  );

  await waitForRendererCondition<boolean>(
    win,
    `(() => {
      const input = document.querySelector('[data-testid="login-pin-input"]');
      const dots = document.querySelector('[data-testid="pin-dots"]');
      return Boolean(input && input.value === '1234' && dots && dots.getAttribute('data-pin-length') === '4');
    })()`,
    3_000,
    'PIN input state to reflect 1234',
  );

  await win.webContents.executeJavaScript(
    `(() => {
      const btn = document.querySelector('[data-testid="login-submit-button"]');
      if (!btn || btn.disabled) return false;
      btn.click();
      return true;
    })()`,
    true,
  );

  const summary = await waitForRendererCondition<{
    medicineCount: number;
    hasDolo: boolean;
  }>(
    win,
    `(() => {
      const pos = document.querySelector('[data-testid="pos-screen"]');
      if (!pos) return null;
      const rows = Array.from(document.querySelectorAll('[data-testid^="medicine-row-"]'));
      if (rows.length < 5) return null;
      const text = document.body.innerText || '';
      const hasDolo = text.includes('Dolo 650');
      if (!hasDolo) return null;
      return { medicineCount: rows.length, hasDolo };
    })()`,
    SMOKE_STEP_TIMEOUT_MS,
    'POS screen and seeded medicines to render after PIN login',
  );

  const bridgeCheck = await win.webContents.executeJavaScript(
    `(async () => {
      const w = window;
      const hasRequire = typeof w.require !== 'undefined';
      const hasProcess = typeof w.process !== 'undefined';
      const bridge = w.desktopBridge;
      if (!bridge || bridge.isElectron !== true) {
        return { ok: false, reason: 'missing desktopBridge' };
      }
      const runtimeInfo = await bridge.getRuntimeInfo();
      return {
        ok: !hasRequire && !hasProcess && Boolean(runtimeInfo && runtimeInfo.apiBaseUrl),
        hasRequire,
        hasProcess,
        apiBaseUrl: runtimeInfo?.apiBaseUrl ?? null,
      };
    })()`,
    true,
  ) as { ok: boolean; hasRequire?: boolean; hasProcess?: boolean; apiBaseUrl?: string | null; reason?: string };

  if (!bridgeCheck.ok) {
    throw new Error(`Desktop bridge / isolation check failed: ${JSON.stringify(bridgeCheck)}`);
  }

  process.stdout.write(
    `${JSON.stringify({
      event: '1pill-desktop-smoke-pass',
      port,
      medicineCount: summary.medicineCount,
      hasDolo: summary.hasDolo,
      apiBaseUrl: bridgeCheck.apiBaseUrl,
    })}\n`,
  );
}

function registerLifecycleHandlers(): void {
  app.on('window-all-closed', () => {
    app.quit();
  });

  app.on('before-quit', (event) => {
    if (cleanupCompleted) {
      return;
    }
    event.preventDefault();
    if (!isQuitting) {
      isQuitting = true;
      void shutdownAndExit(0);
    }
  });

  app.on('will-quit', () => {
    for (const child of [apiChild, voiceChild]) {
      if (isChildAlive(child)) {
        const pid = child.pid;
        try {
          child.kill();
        } catch {
          // ignore
        }
        if (pid && process.platform === 'win32') {
          try {
            spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
              shell: false,
              windowsHide: true,
              stdio: 'ignore',
            });
          } catch {
            // ignore
          }
        }
      }
    }
  });

  const onSignal = () => {
    if (!isQuitting) {
      void shutdownAndExit(0);
    }
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
}

async function bootstrap(): Promise<void> {
  const shouldUseSingleInstanceLock =
    !process.env.ONEPILL_DATA_DIR &&
    !process.env.ONEPILL_SMOKE_TEST &&
    !process.argv.includes('--smoke-test');
  if (shouldUseSingleInstanceLock) {
    const gotLock = app.requestSingleInstanceLock();
    if (!gotLock) {
      app.quit();
      return;
    }

    app.on('second-instance', () => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        if (mainWindow.isMinimized()) {
          mainWindow.restore();
        }
        mainWindow.focus();
      }
    });
  }

  registerLifecycleHandlers();
  await app.whenReady();

  activeDataDir = resolveDataDir();

  ipcMain.handle('desktop:get-runtime-info', () => ({
    apiBaseUrl: `http://127.0.0.1:${apiPort}`,
    appVersion: app.getVersion(),
    dataDir: activeDataDir,
    voiceWorkerUrl,
    voiceWorkerStatus,
  }));

  ipcMain.handle('desktop:get-api-status', () => ({
    online: apiOnline,
  }));

  const voicePaths = resolveVoiceWorkerPaths();
  let reservedVoicePort = 0;
  if (voicePaths) {
    try {
      reservedVoicePort = await findFreeLocalhostPort();
      voicePort = reservedVoicePort;
      voiceWorkerUrl = `http://127.0.0.1:${reservedVoicePort}`;
      voiceWorkerStatus = 'starting';
    } catch (err) {
      console.warn(
        '[desktop] Unable to reserve voice worker port; running without voice:',
        err instanceof Error ? err.message : String(err),
      );
      reservedVoicePort = 0;
      voiceWorkerUrl = null;
      voiceWorkerStatus = 'unavailable';
    }
  } else {
    if (process.env.ONEPILL_DISABLE_VOICE_WORKER !== '1') {
      console.warn('[desktop] Voice worker .venv not found; running without voice.');
    }
    voiceWorkerUrl = null;
    voiceWorkerStatus = 'unavailable';
  }

  apiPort = await startApiServer(activeDataDir, voiceWorkerUrl);

  if (voicePaths && reservedVoicePort > 0) {
    startVoiceWorkerNonBlocking(voicePaths, activeDataDir, apiPort, reservedVoicePort);
  }

  const rendererUrl =
    process.env.ELECTRON_RENDERER_URL?.trim() || `http://127.0.0.1:${apiPort}/`;

  if (!process.env.ELECTRON_RENDERER_URL?.trim()) {
    const allowedOrigin = new URL(rendererUrl).origin;
    const strictCsp =
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self' data:; connect-src 'self' http://127.0.0.1:*; object-src 'none'; base-uri 'self'; frame-ancestors 'none'";
    session.defaultSession.webRequest.onHeadersReceived(
      { urls: [`${allowedOrigin}/*`] },
      (details, callback) => {
        if (details.url.startsWith(`${allowedOrigin}/api`)) {
          callback({ responseHeaders: details.responseHeaders });
          return;
        }
        const responseHeaders = { ...(details.responseHeaders ?? {}) };
        for (const key of Object.keys(responseHeaders)) {
          if (key.toLowerCase() === 'content-security-policy') {
            delete responseHeaders[key];
          }
        }
        responseHeaders['Content-Security-Policy'] = [strictCsp];
        callback({ responseHeaders });
      },
    );
  }

  mainWindow = createMainWindow(rendererUrl);
  await mainWindow.loadURL(rendererUrl);

  if (isSmokeTest) {
    await runSmokeTest(mainWindow, apiPort);
    await shutdownAndExit(0);
  }
}

bootstrap().catch(async (err) => {
  console.error('[desktop] Startup failed:', err);
  await shutdownAndExit(1);
});
