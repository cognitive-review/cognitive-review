import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';

import * as schema from './schema/index.js';

const POSTGRES_PROTOCOLS = new Set(['postgres:', 'postgresql:']);

export interface DatabaseClientOptions {
  maxConnections?: number;
  idleTimeoutSeconds?: number;
  connectionTimeoutSeconds?: number;
  prepareStatements?: boolean;
}

export function parseDatabaseUrl(value: unknown): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error('DATABASE_URL must be a non-empty PostgreSQL URL');
  }

  const candidate = value.trim();
  let parsed: URL;

  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error('DATABASE_URL must be a valid PostgreSQL URL');
  }

  if (!POSTGRES_PROTOCOLS.has(parsed.protocol)) {
    throw new Error('DATABASE_URL must use the postgres or postgresql protocol');
  }

  if (parsed.hostname.length === 0 || parsed.pathname.length <= 1) {
    throw new Error('DATABASE_URL must include a host and database name');
  }

  return candidate;
}

export function databaseUrlFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): string {
  return parseDatabaseUrl(env.DATABASE_URL);
}

function positiveInteger(
  name: string,
  value: number | undefined,
  fallback: number,
): number {
  const result = value ?? fallback;

  if (!Number.isSafeInteger(result) || result <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }

  return result;
}

export function createDatabase(
  databaseUrl: unknown,
  options: DatabaseClientOptions = {},
) {
  const connectionString = parseDatabaseUrl(databaseUrl);
  const maxConnections = positiveInteger(
    'maxConnections',
    options.maxConnections,
    10,
  );
  const idleTimeoutSeconds = positiveInteger(
    'idleTimeoutSeconds',
    options.idleTimeoutSeconds,
    20,
  );
  const connectionTimeoutSeconds = positiveInteger(
    'connectionTimeoutSeconds',
    options.connectionTimeoutSeconds,
    10,
  );

  if (
    options.prepareStatements !== undefined &&
    typeof options.prepareStatements !== 'boolean'
  ) {
    throw new Error('prepareStatements must be a boolean');
  }

  const client = postgres(connectionString, {
    connect_timeout: connectionTimeoutSeconds,
    idle_timeout: idleTimeoutSeconds,
    max: maxConnections,
    prepare: options.prepareStatements ?? true,
  });
  const db = drizzle(client, { schema });
  let closed = false;

  return {
    client,
    db,
    async close(): Promise<void> {
      if (closed) {
        return;
      }

      closed = true;
      await client.end({ timeout: 5 });
    },
  } as const;
}

export type DatabaseConnection = ReturnType<typeof createDatabase>;
export type Database = DatabaseConnection['db'];
