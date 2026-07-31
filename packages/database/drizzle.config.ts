import { defineConfig } from 'drizzle-kit';
import { resolve } from 'node:path';

import { databaseUrlFromEnv } from './src/client.js';

const DEFAULT_LOCAL_DATABASE_URL =
  'postgresql://postgres:postgres@localhost:55432/cognitive_review';

function isErrnoException(error: unknown): error is NodeJS.ErrnoException {
  return (
    error instanceof Error && 'code' in error && typeof error.code === 'string'
  );
}

if (process.env['DATABASE_URL'] === undefined) {
  try {
    process.loadEnvFile(resolve(__dirname, '../../.env'));
  } catch (error: unknown) {
    if (!isErrnoException(error) || error.code !== 'ENOENT') {
      throw error;
    }
  }
}

const databaseUrl = databaseUrlFromEnv({
  DATABASE_URL: process.env['DATABASE_URL'] ?? DEFAULT_LOCAL_DATABASE_URL,
});

export default defineConfig({
  dialect: 'postgresql',
  schema: './src/schema/index.ts',
  out: './migrations',
  dbCredentials: {
    url: databaseUrl,
  },
  strict: true,
  verbose: true,
});
