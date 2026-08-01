'use strict';

const assert = require('node:assert/strict');
const { existsSync, readdirSync } = require('node:fs');
const { resolve } = require('node:path');
const test = require('node:test');

const packageRoot = resolve(__dirname, '..');
const distDirectory = resolve(packageRoot, 'dist');

test('CommonJS consumers can load the root and schema package exports', () => {
  const database = require('@cognitive-review/database');
  const schema = require('@cognitive-review/database/schema');

  assert.equal(
    require.resolve('@cognitive-review/database'),
    resolve(distDirectory, 'index.js'),
  );
  assert.equal(
    require.resolve('@cognitive-review/database/schema'),
    resolve(distDirectory, 'schema/index.js'),
  );
  assert.equal(typeof database.createDatabase, 'function');
  assert.equal(typeof database.createGithubWebhookPersistence, 'function');
  assert.equal(
    typeof database.createGithubCheckRunIntentPersistence,
    'function',
  );
  assert.equal(typeof database.createGenerateQuizJobPersistence, 'function');
  assert.equal(typeof database.createGeneratedQuizPersistence, 'function');
  assert.equal(
    typeof database.createGithubCheckRunDeliveryOutboxPersistence,
    'function',
  );
  assert.equal(typeof database.parseDatabaseUrl, 'function');
  assert.equal(database.users, schema.users);
  assert.equal(database.backgroundJobs, schema.backgroundJobs);
});

test('production output excludes tests and Drizzle configuration', () => {
  const outputFiles = readdirSync(distDirectory, {
    recursive: true,
  }).map(String);

  assert.equal(existsSync(resolve(distDirectory, 'drizzle.config.js')), false);
  assert.equal(
    outputFiles.some((file) => /(?:^|\/).*(?:\.test|\.spec)\./.test(file)),
    false,
  );
});
