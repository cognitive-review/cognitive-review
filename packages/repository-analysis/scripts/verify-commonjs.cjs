'use strict';

const assert = require('node:assert/strict');
const { readdirSync } = require('node:fs');
const { resolve } = require('node:path');

const repositoryAnalysis = require('@cognitive-review/repository-analysis');

assert.equal(
  typeof repositoryAnalysis.assembleRepositoryAnalysisContext,
  'function',
);
assert.equal(repositoryAnalysis.DEFAULT_ANALYSIS_OVERFLOW_STRATEGY, 'error');
assert.equal(
  readdirSync(resolve(__dirname, '../dist')).some((file) =>
    /\.(?:test|spec)\./.test(file),
  ),
  false,
  'production output must not contain test files',
);
