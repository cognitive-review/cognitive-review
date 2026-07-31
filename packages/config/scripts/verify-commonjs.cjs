'use strict';

const assert = require('node:assert/strict');
const { readdirSync } = require('node:fs');
const { resolve } = require('node:path');

const config = require('@cognitive-review/config');
const runtime = require('@cognitive-review/config/runtime');

assert.equal(
  config.DEFAULT_OPENROUTER_MODEL,
  'anthropic/claude-sonnet-4',
);
assert.equal(runtime.parseRuntimeEnvironment, config.parseRuntimeEnvironment);
assert.equal(
  readdirSync(resolve(__dirname, '../dist')).some((file) =>
    /\.(?:test|spec)\./.test(file),
  ),
  false,
  'production output must not contain test files',
);

process.stdout.write('CommonJS package exports loaded successfully.\n');
