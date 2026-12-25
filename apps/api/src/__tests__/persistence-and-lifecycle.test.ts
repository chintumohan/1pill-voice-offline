import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterEach, describe, expect, it } from 'vitest';
import type { MedicineWithStockDto } from '@1pill/shared';
import { startServer } from '../index';

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('Persistent DRAFT recovery across restarts & server lifecycle', () => {
  it('persists DRAFT edits to SQLite immediately and restores exact items and totals on new server startup', async () => {
    const dataDir = createTempDir('1pill-persist-');
    const dbPath = path.join(dataDir, '1pill-pharmacy.db');

    // Boot 1
    const server1 = await startServer({
      dbPath,
      host: '127.0.0.1',
      port: 0,
      getToday: () => '2026-12-23',
    });

    const login1 = await request(server1.app)
      .post('/api/auth/login')
      .send({ username: 'admin', pin: '1234' });
    expect(login1.status).toBe(200);
    const token1 = login1.body.token as string;

    const medsRes = await request(server1.app)
      .get('/api/medicines')
      .set('Authorization', `Bearer ${token1}`);
    const meds = medsRes.body.medicines as MedicineWithStockDto[];
    const dolo = meds.find((m) => m.name === 'Dolo 650')!;
    const panD = meds.find((m) => m.name === 'Pan-D')!;

    // Add Dolo 650 (1 strip) and Pan-D (5 tablets)
    const addDolo = await request(server1.app)
      .post('/api/bills/draft/items')
      .set('Authorization', `Bearer ${token1}`)
      .send({ medicineId: dolo.id, qty: 1, unitType: 'STRIP' });
    expect(addDolo.status).toBe(201);
    const doloItemId = addDolo.body.addedItems[0].id as number;

    const addPanD = await request(server1.app)
      .post('/api/bills/draft/items')
      .set('Authorization', `Bearer ${token1}`)
      .send({ medicineId: panD.id, qty: 5, unitType: 'TABLET' });
    expect(addPanD.status).toBe(201);
    const panDItemId = addPanD.body.addedItems[0].id as number;

    // Edit Dolo item from 1 STRIP -> 4 STRIPs (60 units -> triggers FEFO switch from DL2600 to DL2601)
    const patchDolo = await request(server1.app)
      .patch(`/api/bills/draft/items/${doloItemId}`)
      .set('Authorization', `Bearer ${token1}`)
      .send({ qty: 4, unitType: 'STRIP' });
    expect(patchDolo.status).toBe(200);
    expect(patchDolo.body.draft.items[0].batchNo).toBe('DL2601');
    expect(patchDolo.body.draft.items[0].qtyUnits).toBe(60);

    // Edit Pan-D to 15 tablets -> exact 220.00
    const patchPanD = await request(server1.app)
      .patch(`/api/bills/draft/items/${panDItemId}`)
      .set('Authorization', `Bearer ${token1}`)
      .send({ qty: 15 });
    expect(patchPanD.status).toBe(200);

    const beforeRestartDraft = patchPanD.body.draft;
    expect(beforeRestartDraft.items).toHaveLength(2);
    expect(beforeRestartDraft.totalAmount).toBe(354.4); // 134.40 + 220.00

    // Shut down server 1 and close DB cleanly
    await server1.close();

    // Boot 2 against the same SQLite DB file
    const server2 = await startServer({
      dbPath,
      host: '127.0.0.1',
      port: 0,
      getToday: () => '2026-12-23',
    });

    try {
      // Ephemeral per-boot token from server 1 must be rejected on server 2
      const staleTokenCheck = await request(server2.app)
        .get('/api/bills/draft')
        .set('Authorization', `Bearer ${token1}`);
      expect(staleTokenCheck.status).toBe(401);

      const login2 = await request(server2.app)
        .post('/api/auth/login')
        .send({ username: 'admin', pin: '1234' });
      expect(login2.status).toBe(200);
      const token2 = login2.body.token as string;

      const restoredRes = await request(server2.app)
        .get('/api/bills/draft')
        .set('Authorization', `Bearer ${token2}`);
      expect(restoredRes.status).toBe(200);

      const restoredDraft = restoredRes.body.draft;
      expect(restoredDraft.id).toBe(beforeRestartDraft.id);
      expect(restoredDraft.subtotalAmount).toBe(beforeRestartDraft.subtotalAmount);
      expect(restoredDraft.taxAmount).toBe(beforeRestartDraft.taxAmount);
      expect(restoredDraft.totalAmount).toBe(beforeRestartDraft.totalAmount);
      expect(restoredDraft.items).toEqual(beforeRestartDraft.items);

      // Remove one item and verify immediate persistence
      const afterDelete = await request(server2.app)
        .delete(`/api/bills/draft/items/${doloItemId}`)
        .set('Authorization', `Bearer ${token2}`);
      expect(afterDelete.status).toBe(200);
      expect(afterDelete.body.draft.items).toHaveLength(1);
      expect(afterDelete.body.draft.totalAmount).toBe(220.0);

      // Clear draft cleanly
      const clearRes = await request(server2.app)
        .delete('/api/bills/draft')
        .set('Authorization', `Bearer ${token2}`);
      expect(clearRes.status).toBe(200);
      expect(clearRes.body).toEqual({ ok: true, draft: null });
    } finally {
      await server2.close();
    }
  });

  it('spawns compiled entrypoint on PORT=0, emits JSON listening line, serves WEB_DIST_DIR SPA, returns JSON 404 for unknown /api/*, and exits 0 on IPC shutdown', async () => {
    const distEntry = path.resolve(__dirname, '../../dist/index.js');
    if (!fs.existsSync(distEntry)) {
      throw new Error(`Missing built entrypoint at ${distEntry}`);
    }

    const dataDir = createTempDir('1pill-ipc-data-');
    const webDir = createTempDir('1pill-ipc-web-');
    fs.writeFileSync(
      path.join(webDir, 'index.html'),
      '<!doctype html><html><body>1Pill Web SPA</body></html>',
      'utf8',
    );

    const child = spawn(process.execPath, [distEntry], {
      cwd: path.resolve(__dirname, '../..'),
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      env: {
        ...process.env,
        HOST: '127.0.0.1',
        PORT: '0',
        ONEPILL_DATA_DIR: dataDir,
        WEB_DIST_DIR: webDir,
      },
    });

    try {
      const listeningInfo = await new Promise<{
        event: string;
        port: number;
        host: string;
        dbPath: string;
      }>((resolve, reject) => {
        let buffer = '';
        let stderr = '';
        const timer = setTimeout(() => {
          reject(new Error(`Timed out waiting for listening event. stderr=${stderr}`));
        }, 10000);

        child.stderr?.on('data', (chunk) => {
          stderr += chunk.toString('utf8');
        });

        child.stdout?.on('data', (chunk) => {
          buffer += chunk.toString('utf8');
          const lines = buffer.split(/\r?\n/);
          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed.startsWith('{')) continue;
            try {
              const parsed = JSON.parse(trimmed) as {
                event?: string;
                port?: number;
                host?: string;
                dbPath?: string;
              };
              if (parsed.event === '1pill-api-listening' && typeof parsed.port === 'number') {
                clearTimeout(timer);
                resolve({
                  event: parsed.event,
                  port: parsed.port,
                  host: parsed.host ?? '127.0.0.1',
                  dbPath: parsed.dbPath ?? '',
                });
                return;
              }
            } catch {
              // ignore non-JSON lines
            }
          }
        });

        child.once('exit', (code) => {
          clearTimeout(timer);
          reject(new Error(`Child exited early with code ${code}. stderr=${stderr}`));
        });
      });

      expect(listeningInfo.port).toBeGreaterThan(0);
      expect(listeningInfo.host).toBe('127.0.0.1');
      expect(listeningInfo.dbPath).toBe(path.join(dataDir, '1pill-pharmacy.db'));

      const baseUrl = `http://127.0.0.1:${listeningInfo.port}`;

      const healthRes = await fetch(`${baseUrl}/api/health`);
      expect(healthRes.status).toBe(200);
      const healthJson = (await healthRes.json()) as { status: string; seeded: boolean };
      expect(healthJson.status).toBe('ok');
      expect(healthJson.seeded).toBe(true);

      const api404 = await fetch(`${baseUrl}/api/does-not-exist`);
      expect(api404.status).toBe(404);
      const api404Json = (await api404.json()) as { error: { code: string } };
      expect(api404Json.error.code).toBe('NOT_FOUND');

      const spaRes = await fetch(`${baseUrl}/pos/draft`);
      expect(spaRes.status).toBe(200);
      const spaHtml = await spaRes.text();
      expect(spaHtml).toContain('1Pill Web SPA');

      const exitCode = await new Promise<number | null>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('IPC shutdown timed out')), 5000);
        child.once('exit', (code) => {
          clearTimeout(timer);
          resolve(code);
        });
        child.send({ type: 'shutdown' });
      });

      expect(exitCode).toBe(0);
    } finally {
      if (child.exitCode === null) {
        child.kill('SIGKILL');
      }
    }
  });
});
