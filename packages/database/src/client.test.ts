import { describe, expect, it } from 'vitest';

import {
  createDatabase,
  databaseUrlFromEnv,
  parseDatabaseUrl,
} from './client.js';

describe('database URL validation', () => {
  it.each([
    'postgres://user:password@localhost:5432/cognitive_review',
    'postgresql://user:password@db.example.com/cognitive_review?sslmode=require',
  ])('accepts a PostgreSQL connection URL', (databaseUrl) => {
    expect(parseDatabaseUrl(databaseUrl)).toBe(databaseUrl);
    expect(databaseUrlFromEnv({ DATABASE_URL: databaseUrl })).toBe(databaseUrl);
  });

  it.each([
    undefined,
    '',
    'not-a-url',
    'https://db.example.com/cognitive_review',
    'postgresql://db.example.com',
  ])('rejects unsafe database configuration', (databaseUrl) => {
    expect(() => parseDatabaseUrl(databaseUrl)).toThrow(/DATABASE_URL/);
  });

  it('does not expose credentials when validation fails', () => {
    const secret = 'should-never-appear';
    let caughtError: unknown;

    try {
      parseDatabaseUrl(`https://user:${secret}@db.example.com/database`);
    } catch (error: unknown) {
      caughtError = error;
    }

    expect(caughtError).toBeInstanceOf(Error);
    if (caughtError instanceof Error) {
      expect(caughtError.message).not.toContain(secret);
    }
  });
});

describe('database client factory', () => {
  const databaseUrl =
    'postgresql://user:password@localhost:5432/cognitive_review';

  it('validates pool settings before creating a client', () => {
    expect(() => createDatabase(databaseUrl, { maxConnections: 0 })).toThrow(
      'maxConnections must be a positive integer',
    );
    expect(() =>
      createDatabase(databaseUrl, { idleTimeoutSeconds: 1.5 }),
    ).toThrow('idleTimeoutSeconds must be a positive integer');
    expect(() =>
      createDatabase(databaseUrl, {
        prepareStatements: 'yes',
      }),
    ).toThrow('prepareStatements must be a boolean');
  });

  it('creates a lazy typed client without opening a connection', async () => {
    const connection = createDatabase(databaseUrl, { maxConnections: 2 });

    expect(connection.db).toBeDefined();
    expect(connection.client).toBeDefined();

    await connection.close();
    await connection.close();
  });
});
