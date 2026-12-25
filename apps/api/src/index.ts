import http from 'node:http';
import type Database from 'better-sqlite3';
import type { Express } from 'express';
import { createApp, type CreateAppOptions } from './app';
import type { TokenService } from './auth';

export { createApp, type AppInstance, type CreateAppOptions } from './app';
export * from './db';
export * from './auth';
export * from './services';

export interface StartServerOptions extends CreateAppOptions {
  host?: string;
  port?: number;
}

export interface RunningServer {
  app: Express;
  server: http.Server;
  host: string;
  port: number;
  db: Database.Database;
  dbPath: string;
  tokenService: TokenService;
  close: () => Promise<void>;
}

export async function startServer(
  options: StartServerOptions = {},
): Promise<RunningServer> {
  const envHost = process.env.HOST?.trim();
  const host = options.host?.trim() || envHost || '127.0.0.1';
  const envPortStr = process.env.PORT?.trim();
  const rawPort =
    options.port !== undefined
      ? options.port
      : envPortStr
        ? Number(envPortStr)
        : 3001;
  const port = Number.isFinite(rawPort) && rawPort >= 0 ? rawPort : 3001;

  const instance = createApp(options);
  const server = http.createServer(instance.app);

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      server.off('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.off('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });

  const address = server.address();
  const actualPort =
    typeof address === 'object' && address !== null ? address.port : port;

  let closed = false;
  const close = async (): Promise<void> => {
    if (closed) {
      return;
    }
    closed = true;

    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
    instance.close();
  };

  return {
    app: instance.app,
    server,
    host,
    port: actualPort,
    db: instance.db,
    dbPath: instance.dbPath,
    tokenService: instance.tokenService,
    close,
  };
}

async function main(): Promise<void> {
  const running = await startServer();

  process.stdout.write(
    `${JSON.stringify({
      event: '1pill-api-listening',
      port: running.port,
      host: running.host,
      dbPath: running.dbPath,
    })}\n`,
  );

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    try {
      await running.close();
    } finally {
      process.exit(0);
    }
  };

  process.on('message', (msg: unknown) => {
    if (
      typeof msg === 'object' &&
      msg !== null &&
      (msg as { type?: unknown }).type === 'shutdown'
    ) {
      void shutdown();
    }
  });

  process.on('SIGINT', () => {
    void shutdown();
  });

  process.on('SIGTERM', () => {
    void shutdown();
  });
}

if (require.main === module) {
  main().catch((err) => {
    console.error('[1pill-api] Failed to start server:', err);
    process.exit(1);
  });
}
