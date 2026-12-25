import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { serve } from '@hono/node-server';
import { createApp } from './app.js';
import { HealthDatabase } from './db.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const port = Number(process.env.PORT ?? 3100);
const host = process.env.HOST ?? '0.0.0.0';
const dataDir = path.resolve(process.env.DATA_DIR ?? path.join(process.cwd(), 'data'));
const staticDir = path.resolve(process.env.STATIC_DIR ?? path.join(__dirname, '..', 'web'));

const db = new HealthDatabase({
  dataDir,
  initPasscode: process.env.APP_PASSCODE ?? 'health2026',
  masterKey: process.env.APP_MASTER_KEY,
});

const app = createApp({ db, staticDir });

const server = serve({
  fetch: app.fetch,
  port,
  hostname: host,
});

console.log(`[health-coach] ready on http://${host}:${port} (dataDir=${dataDir})`);

const shutdown = () => {
  server.close(() => {
    db.close();
    process.exit(0);
  });
};

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
