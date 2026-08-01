'use strict';

const assert = require('node:assert/strict');
const { readdirSync } = require('node:fs');
const { resolve } = require('node:path');

const quizEngine = require('@cognitive-review/quiz-engine');

assert.equal(typeof quizEngine.createOpenRouterQuizGenerator, 'function');
assert.equal(
  quizEngine.OPENROUTER_CHAT_COMPLETIONS_URL,
  'https://openrouter.ai/api/v1/chat/completions',
);
assert.equal(
  readdirSync(resolve(__dirname, '../dist')).some((file) =>
    /\.(?:test|spec)\./.test(file),
  ),
  false,
  'production output must not contain test files',
);
