import { defineConfig } from 'drizzle-kit';

import { databaseUrlFromEnv } from './src/client.js';

export default defineConfig({
  dialect: 'postgresql',
  schema: './src/schema/index.ts',
  out: './migrations',
  dbCredentials: {
    url: databaseUrlFromEnv(process.env),
  },
  strict: true,
  verbose: true,
});
