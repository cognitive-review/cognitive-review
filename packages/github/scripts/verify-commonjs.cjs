const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const test = require('node:test');

const github = require('..');

test('CommonJS consumers can load the outbound GitHub boundary', () => {
  assert.equal(github.COGNITIVE_REVIEW_CHECK_NAME, 'Cognitive Review');
  assert.equal(
    github.COGNITIVE_REVIEW_CHECK_EXTERNAL_ID_PREFIX,
    'cognitive-review:v1',
  );
  assert.equal(
    github.COGNITIVE_REVIEW_COMMENT_MARKER,
    '<!-- cognitive-review:persistent-comment:v1 -->',
  );
  assert.equal(typeof github.createGitHubAppClientFactory, 'function');
  assert.equal(typeof github.createCognitiveReviewGitHubClient, 'function');
  assert.equal(typeof github.createCognitiveReviewCheckRunIntent, 'function');
  assert.equal(
    typeof github.renderCognitiveReviewPullRequestComment,
    'function',
  );
  assert.equal(typeof github.GitHubProviderError, 'function');
});

test('CommonJS output preserves the ESM-only Octokit dynamic import', () => {
  const source = readFileSync(join(__dirname, '..', 'dist', 'octokit-app.js'));
  assert.match(source.toString(), /await import\('@octokit\/app'\)/);
  assert.doesNotMatch(source.toString(), /require\('@octokit\/app'\)/);
});
