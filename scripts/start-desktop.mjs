import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { ensureElectron } from './ensure-electron.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

const electronExe = ensureElectron();
const desktopDir = path.resolve(REPO_ROOT, 'apps', 'desktop');

const childEnv = {
  ...process.env,
  ONEPILL_NODE_PATH: process.execPath,
};
delete childEnv.ELECTRON_RUN_AS_NODE;

const child = spawn(electronExe, [desktopDir, ...process.argv.slice(2)], {
  cwd: REPO_ROOT,
  shell: false,
  stdio: 'inherit',
  env: childEnv,
});

child.on('error', (err) => {
  console.error('[start-desktop] Failed to launch Electron:', err);
  process.exit(1);
});

child.on('exit', (code, signal) => {
  if (signal) {
    process.exit(1);
  }
  process.exit(code ?? 0);
});
