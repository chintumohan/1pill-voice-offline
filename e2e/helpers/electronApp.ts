import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import {
  _electron as electron,
  type ElectronApplication,
  type Page,
} from '@playwright/test';
import { DESKTOP_DIR, DESKTOP_ENTRY, resolveElectronExe } from './constants';
import { createTempDataDir, removeDirWithRetry } from './tempDir';

export interface WindowsProcessInfo {
  ProcessId: number;
  ParentProcessId: number;
  Name: string;
  CommandLine: string | null;
}

export function listProjectApiNodeProcesses(): WindowsProcessInfo[] {
  if (process.platform !== 'win32') {
    return [];
  }
  const psCommand =
    "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Select-Object ProcessId,ParentProcessId,Name,CommandLine | ConvertTo-Json -Compress";
  const result = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', psCommand],
    {
      shell: false,
      windowsHide: true,
      encoding: 'utf8',
    },
  );
  if (result.status !== 0 || !result.stdout.trim()) {
    return [];
  }
  try {
    const parsed = JSON.parse(result.stdout.trim()) as
      | WindowsProcessInfo
      | WindowsProcessInfo[];
    const list = Array.isArray(parsed) ? parsed : [parsed];
    return list.filter((proc) =>
      (proc.CommandLine ?? '').toLowerCase().includes('apps\\api\\dist\\index.js'),
    );
  } catch {
    return [];
  }
}

export function listProjectVoiceWorkerProcesses(): WindowsProcessInfo[] {
  if (process.platform !== 'win32') {
    return [];
  }
  const psCommand =
    "Get-CimInstance Win32_Process -Filter \"Name='python.exe'\" | Select-Object ProcessId,ParentProcessId,Name,CommandLine | ConvertTo-Json -Compress";
  const result = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', psCommand],
    {
      shell: false,
      windowsHide: true,
      encoding: 'utf8',
    },
  );
  if (result.status !== 0 || !result.stdout.trim()) {
    return [];
  }
  try {
    const parsed = JSON.parse(result.stdout.trim()) as
      | WindowsProcessInfo
      | WindowsProcessInfo[];
    const list = Array.isArray(parsed) ? parsed : [parsed];
    return list.filter((proc) => {
      const cmd = (proc.CommandLine ?? '').toLowerCase();
      return (
        cmd.includes('voice-worker') ||
        (cmd.includes('app.main') && cmd.includes('-m'))
      );
    });
  } catch {
    return [];
  }
}

function findChildElectronPidWindows(parentPid: number): number {
  if (process.platform !== 'win32' || parentPid <= 0) {
    return -1;
  }
  const psCommand =
    "Get-CimInstance Win32_Process -Filter \"Name='electron.exe'\" | Select-Object ProcessId,ParentProcessId | ConvertTo-Json -Compress";
  const result = spawnSync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', psCommand],
    {
      shell: false,
      windowsHide: true,
      encoding: 'utf8',
    },
  );
  if (result.status !== 0 || !result.stdout.trim()) {
    return -1;
  }
  try {
    const parsed = JSON.parse(result.stdout.trim()) as
      | { ProcessId: number; ParentProcessId: number }
      | Array<{ ProcessId: number; ParentProcessId: number }>;
    const list = Array.isArray(parsed) ? parsed : [parsed];
    const match = list.find((proc) => proc.ParentProcessId === parentPid);
    return match ? match.ProcessId : -1;
  } catch {
    return -1;
  }
}

export interface ElectronSessionOptions {
  dataDir?: string;
  keepDataDir?: boolean;
  headless?: boolean;
  extraEnv?: Record<string, string | undefined>;
}

export interface ElectronSessionHandle {
  app: ElectronApplication;
  page: Page;
  dataDir: string;
  electronPid: number;
  childNodePids: number[];
  close: (options?: { deleteDataDir?: boolean }) => Promise<void>;
}

export async function launchElectronSession(
  options: ElectronSessionOptions = {},
): Promise<ElectronSessionHandle> {
  if (!fs.existsSync(DESKTOP_ENTRY)) {
    throw new Error(
      `Desktop entrypoint not built at ${DESKTOP_ENTRY}. Run "npm run build -w @1pill/desktop" first.`,
    );
  }

  const electronExe = resolveElectronExe();
  const ownedDataDir = !options.dataDir;
  const dataDir = options.dataDir ?? createTempDataDir('1pill-electron-e2e-');
  fs.mkdirSync(dataDir, { recursive: true });

  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && k !== 'ELECTRON_RUN_AS_NODE') {
      env[k] = v;
    }
  }
  env.ONEPILL_DATA_DIR = dataDir;
  env.ONEPILL_NODE_PATH = process.execPath;
  env.ONEPILL_HEADLESS = options.headless === false ? '0' : '1';
  if (options.extraEnv) {
    for (const [k, v] of Object.entries(options.extraEnv)) {
      if (v === undefined) {
        delete env[k];
      } else {
        env[k] = v;
      }
    }
  }

  const app = await electron.launch({
    executablePath: electronExe,
    args: [DESKTOP_DIR],
    env,
    timeout: 30_000,
  });

  const proc = app.process();
  const wrapperPid = proc.pid ?? -1;

  const page = await app.firstWindow({ timeout: 30_000 });
  await page.waitForSelector('[data-testid="pin-login-screen"]', {
    state: 'visible',
    timeout: 25_000,
  });

  // On Windows Playwright launches Electron via cmd.exe (shell=true), so proc.pid is cmd.exe.
  // Resolve the actual electron.exe main-process PID before matching child node.exe processes.
  const evalPid = await app.evaluate(() => process.pid).catch(() => -1);
  let electronPid = typeof evalPid === 'number' && evalPid > 0 ? evalPid : -1;
  if (electronPid <= 0 && process.platform === 'win32' && wrapperPid > 0) {
    electronPid = findChildElectronPidWindows(wrapperPid);
  }
  if (electronPid <= 0) {
    electronPid = wrapperPid;
  }

  const childNodePids = listProjectApiNodeProcesses()
    .filter((p) => p.ParentProcessId === electronPid)
    .map((p) => p.ProcessId);

  let closed = false;
  const close = async (closeOpts?: { deleteDataDir?: boolean }) => {
    if (!closed) {
      closed = true;
      let closedGracefully = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          app.close().then(() => {
            closedGracefully = true;
          }),
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error('Electron app.close() timed out after 8000ms')),
              8_000,
            );
          }),
        ]);
      } catch {
        closedGracefully = false;
      } finally {
        if (timer) {
          clearTimeout(timer);
        }
      }

      if (!closedGracefully && process.platform === 'win32') {
        const pidsToKill = new Set<number>();
        if (electronPid > 0) {
          pidsToKill.add(electronPid);
        }
        if (wrapperPid > 0) {
          pidsToKill.add(wrapperPid);
        }
        for (const apiProc of listProjectApiNodeProcesses()) {
          if (
            childNodePids.includes(apiProc.ProcessId) ||
            (electronPid > 0 && apiProc.ParentProcessId === electronPid)
          ) {
            pidsToKill.add(apiProc.ProcessId);
          }
        }
        for (const voiceProc of listProjectVoiceWorkerProcesses()) {
          if (electronPid > 0 && voiceProc.ParentProcessId === electronPid) {
            pidsToKill.add(voiceProc.ProcessId);
          }
        }
        for (const pid of pidsToKill) {
          spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
            shell: false,
            windowsHide: true,
            stdio: 'ignore',
          });
        }
      }
    }

    const shouldDelete =
      closeOpts?.deleteDataDir ??
      (options.keepDataDir === undefined ? ownedDataDir : !options.keepDataDir);
    if (shouldDelete) {
      await removeDirWithRetry(dataDir);
    }
  };

  return {
    app,
    page,
    dataDir,
    electronPid,
    childNodePids,
    close,
  };
}
