import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const ELECTRON_ZIP_NAME = 'electron-v29.4.6-win32-x64.zip';

function resolveElectronDir() {
  const candidates = [
    path.join(REPO_ROOT, 'node_modules', 'electron'),
    path.join(REPO_ROOT, 'apps', 'desktop', 'node_modules', 'electron'),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(dir)) {
      return dir;
    }
  }
  throw new Error(
    `Could not find installed electron package in: ${candidates.join(', ')}. Run npm install first.`,
  );
}

function findCachedElectronZip() {
  const localAppData =
    process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  const cacheDir = path.join(localAppData, 'electron', 'Cache');
  if (!fs.existsSync(cacheDir)) {
    return null;
  }

  const directPath = path.join(cacheDir, ELECTRON_ZIP_NAME);
  if (fs.existsSync(directPath)) {
    return directPath;
  }

  const entries = fs.readdirSync(cacheDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isDirectory()) {
      const nestedPath = path.join(cacheDir, entry.name, ELECTRON_ZIP_NAME);
      if (fs.existsSync(nestedPath)) {
        return nestedPath;
      }
    }
  }

  return null;
}

function ensurePathTxt(electronDir) {
  const pathTxt = path.join(electronDir, 'path.txt');
  const expected = 'electron.exe';
  if (!fs.existsSync(pathTxt) || fs.readFileSync(pathTxt, 'utf8').trim() !== expected) {
    fs.writeFileSync(pathTxt, expected, 'utf8');
  }
}

export function ensureElectron() {
  const electronDir = resolveElectronDir();
  const distDir = path.join(electronDir, 'dist');
  const electronExe = path.join(distDir, 'electron.exe');

  if (fs.existsSync(electronExe)) {
    ensurePathTxt(electronDir);
    return electronExe;
  }

  const cachedZip = findCachedElectronZip();
  if (cachedZip) {
    console.log(`[ensure-electron] Extracting cached Electron from ${cachedZip}...`);
    fs.rmSync(distDir, { recursive: true, force: true });
    fs.mkdirSync(distDir, { recursive: true });

    const result = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        'Expand-Archive -LiteralPath $env:ONEPILL_ELECTRON_ZIP -DestinationPath $env:ONEPILL_ELECTRON_DEST -Force',
      ],
      {
        shell: false,
        stdio: 'inherit',
        env: {
          ...process.env,
          ONEPILL_ELECTRON_ZIP: cachedZip,
          ONEPILL_ELECTRON_DEST: distDir,
        },
      },
    );

    if (result.error) {
      throw result.error;
    }
    if (result.status !== 0) {
      throw new Error(
        `PowerShell Expand-Archive exited with status ${result.status ?? 'unknown'}`,
      );
    }
  } else {
    const installScript = path.join(electronDir, 'install.js');
    if (!fs.existsSync(installScript)) {
      throw new Error(
        `Cached zip ${ELECTRON_ZIP_NAME} not found and fallback install script missing at ${installScript}`,
      );
    }
    console.log(`[ensure-electron] Cache miss; running fallback ${installScript}...`);
    const result = spawnSync(process.execPath, [installScript], {
      cwd: electronDir,
      shell: false,
      stdio: 'inherit',
    });
    if (result.error) {
      throw result.error;
    }
    if (result.status !== 0) {
      throw new Error(
        `Electron install.js exited with status ${result.status ?? 'unknown'}`,
      );
    }
  }

  if (!fs.existsSync(electronExe)) {
    throw new Error(`Electron binary missing after setup at ${electronExe}`);
  }

  ensurePathTxt(electronDir);
  console.log(`[ensure-electron] Electron ready at ${electronExe}`);
  return electronExe;
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  path.resolve(fileURLToPath(import.meta.url)) === path.resolve(process.argv[1]);

if (isDirectRun) {
  ensureElectron();
}
