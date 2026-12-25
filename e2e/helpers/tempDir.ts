import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function createTempDataDir(prefix = '1pill-e2e-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export async function removeDirWithRetry(
  dirPath: string,
  maxAttempts = 10,
  delayMs = 150,
): Promise<void> {
  if (!fs.existsSync(dirPath)) {
    return;
  }

  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      fs.rmSync(dirPath, { recursive: true, force: true });
      return;
    } catch (err) {
      lastError = err;
      if (attempt < maxAttempts) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
      }
    }
  }

  if (lastError) {
    throw lastError;
  }
}
