import { execFileSync, execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

const apiDir = path.join(rootDir, 'apps', 'api');
const sharedDir = path.join(rootDir, 'packages', 'shared');
const desktopDir = path.join(rootDir, 'apps', 'desktop');
const stagedApiDir = path.join(desktopDir, 'staged', 'api');

function run(cmd, cwd) {
  console.log(`> ${cmd}`);
  execSync(cmd, { cwd, stdio: 'inherit' });
}

fs.rmSync(stagedApiDir, { recursive: true, force: true });
fs.mkdirSync(stagedApiDir, { recursive: true });

// 1. Copy compiled API dist
fs.cpSync(path.join(apiDir, 'dist'), path.join(stagedApiDir, 'dist'), {
  recursive: true,
});

// 2. Write production package.json without workspace:* reference
const apiPkg = JSON.parse(
  fs.readFileSync(path.join(apiDir, 'package.json'), 'utf8'),
);
const prodDeps = { ...(apiPkg.dependencies || {}) };
delete prodDeps['@1pill/shared'];

const stagedPkg = {
  name: apiPkg.name,
  version: apiPkg.version,
  private: true,
  main: './dist/index.js',
  dependencies: prodDeps,
};
fs.writeFileSync(
  path.join(stagedApiDir, 'package.json'),
  JSON.stringify(stagedPkg, null, 2),
  'utf8',
);

// 3. Install production dependencies into staged/api
run('npm install --omit=dev --no-audit --no-fund', stagedApiDir);

// 4. Copy @1pill/shared compiled output into staged/api/node_modules/@1pill/shared
const stagedSharedDir = path.join(
  stagedApiDir,
  'node_modules',
  '@1pill',
  'shared',
);
fs.mkdirSync(stagedSharedDir, { recursive: true });
fs.cpSync(path.join(sharedDir, 'dist'), path.join(stagedSharedDir, 'dist'), {
  recursive: true,
});
fs.copyFileSync(
  path.join(sharedDir, 'package.json'),
  path.join(stagedSharedDir, 'package.json'),
);

// 5. Verify better-sqlite3 N-API binary loads under Electron; rebuild only if needed
const desktopPkg = JSON.parse(
  fs.readFileSync(path.join(desktopDir, 'package.json'), 'utf8'),
);
const electronVersion = String(
  desktopPkg.devDependencies?.electron || '29.4.6',
).replace(/^[^0-9]*/, '');

const electronExe = path.join(
  rootDir,
  'node_modules',
  'electron',
  'dist',
  process.platform === 'win32' ? 'electron.exe' : 'electron',
);

let nativeWorks = false;
if (fs.existsSync(electronExe)) {
  const probeFile = path.join(stagedApiDir, '_probe_sqlite.cjs');
  try {
    const sqliteModulePath = path.join(stagedApiDir, 'node_modules', 'better-sqlite3');
    fs.writeFileSync(
      probeFile,
      `const D = require(${JSON.stringify(sqliteModulePath)}); const db = new D(':memory:'); console.log(db.prepare('SELECT 1+1 AS ok').get().ok); db.close();\n`,
      'utf8',
    );
    const out = execFileSync(electronExe, [probeFile], {
      cwd: rootDir,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      stdio: 'pipe',
    })
      .toString()
      .trim();
    nativeWorks = out === '2';
    if (nativeWorks) {
      console.log('Verified better-sqlite3 N-API prebuild under Electron.');
    }
  } catch (err) {
    console.warn('Electron native check stderr:', err?.stderr?.toString?.() || err?.message);
    nativeWorks = false;
  } finally {
    fs.rmSync(probeFile, { force: true });
  }
}

if (!nativeWorks) {
  if (process.env.ONEPILL_SKIP_NATIVE_REBUILD === '1') {
    console.warn(
      'Skipping electron-rebuild because ONEPILL_SKIP_NATIVE_REBUILD=1 is set.',
    );
  } else {
    const rebuildBin = path.join(
      rootDir,
      'node_modules',
      '.bin',
      process.platform === 'win32' ? 'electron-rebuild.cmd' : 'electron-rebuild',
    );
    const venvPython = path.join(
      rootDir,
      'services',
      'voice-worker',
      '.venv',
      'Scripts',
      'python.exe',
    );
    const rebuildEnv = { ...process.env };
    if (fs.existsSync(venvPython) && !rebuildEnv.PYTHON) {
      rebuildEnv.PYTHON = venvPython;
      rebuildEnv.npm_config_python = venvPython;
    }
    console.log(`> "${rebuildBin}" -v ${electronVersion} -m "${stagedApiDir}" -f -w better-sqlite3`);
    execSync(
      `"${rebuildBin}" -v ${electronVersion} -m "${stagedApiDir}" -f -w better-sqlite3`,
      { cwd: rootDir, env: rebuildEnv, stdio: 'inherit' },
    );
  }
}

console.log(`Staged API resources at ${stagedApiDir}`);
