# Cognitive Review — MVP Specification

**Product name:** Cognitive Review
**Abbreviation:** CGR
**Product type:** Open-source GitHub App and hosted SaaS
**Primary integration:** GitHub
**AI provider:** OpenRouter only
**SaaS deployment:** Railway

## 1. Product goal

Cognitive Review verifies that at least one person genuinely understands a
pull request change before the change can be merged.

After a pull request is created or updated, CGR:

1. analyzes the changes in the PR;
2. generates a short quiz;
3. lets a reviewer take the quiz in CGR's own web UI;
4. evaluates the answers;
5. writes the result back to the GitHub pull request; and
6. permits merging only after the required score is achieved.

The core product idea is:

> Git blame shows who wrote the code. Cognitive Review shows who proved they
> understand it.

## 2. Primary use case

A development team installs Cognitive Review as a GitHub App.

Each repository may contain a configuration file:

```yaml
# .cognitive-review.yml
version: 1

ai:
  model: anthropic/claude-sonnet-4

quiz:
  questions: 5
  passing_score: 80
```

When a pull request is opened, a GitHub check is created:

```text
Cognitive Review
Quiz generation in progress
```

After the quiz is generated:

```text
Cognitive Review
Action required

Complete the comprehension quiz before merging.
```

The reviewer clicks `Details`, signs in with GitHub, and completes the quiz.

After completion, the pull request shows a result such as:

```text
Cognitive Review passed

Reviewer: @david
Score: 80%
Attempt: 2
Commit: 9a83f12
```

The required status check changes to `success`, allowing the pull request to be
merged.

## 3. MVP scope

The MVP must include:

- GitHub App installation;
- GitHub webhook ingestion;
- detection of pull request creation and updates;
- loading `.cognitive-review.yml`;
- retrieval of the PR diff and relevant files through the GitHub API;
- quiz generation through OpenRouter;
- a first-party web UI for the quiz;
- GitHub authentication;
- answer evaluation;
- persistence of attempts and results;
- a required GitHub check;
- a result comment directly in the pull request;
- a simple dashboard;
- a hosted SaaS mode; and
- an open-source, self-hosted mode.

## 4. Out of scope for the MVP

The MVP will not include:

- GitLab or Bitbucket;
- AI providers other than OpenRouter;
- repository cloning;
- an E2B sandbox;
- build or test execution;
- AST analysis;
- language servers;
- embeddings or a vector database;
- Slack, Jira, or Linear integrations;
- employee leaderboards;
- individual cognitive-debt scores;
- gamification;
- time limits;
- cheating prevention;
- attempt limits;
- spaced repetition;
- implementation prediction before code is shown;
- complex roles or permissions inside CGR; or
- payments and billing.

## 5. Technology stack

### Backend

- Node.js
- TypeScript
- NestJS
- Drizzle ORM
- PostgreSQL
- Octokit
- Zod
- AI SDK Core
- `@openrouter/ai-sdk-provider`

### Frontend

- React
- Vite
- TanStack Router
- TanStack Query
- TanStack Form

### Deployment

- Railway App Service
- Railway PostgreSQL
- one Node.js process
- NestJS serves both the API and the static React build

## 6. Architecture

```text
GitHub
   │
   │ webhooks + REST API
   ▼
NestJS application
   ├── GitHub App integration
   ├── GitHub OAuth
   ├── REST API
   ├── background job worker
   ├── PR context builder
   ├── quiz generator
   ├── answer grader
   ├── GitHub Check updater
   └── React static files
            │
            ├── PostgreSQL
            └── OpenRouter
```

For the MVP, the HTTP API, webhook processing, background-job polling, quiz
generation, and React frontend all run in a single NestJS process and one
Railway service.

## 7. Monorepo structure

```text
apps/
  api/
    src/
      modules/
        auth/
        github/
        repositories/
        pull-requests/
        quizzes/
        attempts/
        dashboard/
        jobs/
        ai/

  web/
    src/
      routes/
      features/
        auth/
        quiz/
        dashboard/
        settings/

packages/
  database/
  contracts/
  config/
  github/
  quiz-engine/
  repository-analysis/
```

The monorepo uses pnpm workspaces.

## 8. GitHub App

### Required permissions

```text
Metadata:       Read
Contents:       Read
Pull requests:  Read & Write
Checks:         Read & Write
```

`Pull requests: Write` is required to create and update the CGR comment.

### Webhook events

The GitHub App subscribes to:

```text
pull_request
pull_request_review
installation
installation_repositories
```

The relevant `pull_request` actions are:

```text
opened
reopened
synchronize
ready_for_review
closed
```

The relevant `pull_request_review` actions are:

```text
submitted
dismissed
```

### Required check

The GitHub check is always named:

```text
Cognitive Review
```

The user configures this check as required in GitHub branch protection or a
ruleset.

## 9. Pull request lifecycle

### 9.1 Pull request creation

On `pull_request.opened`:

1. verify the webhook signature;
2. persist the webhook delivery;
3. create or update the repository and pull request records;
4. create a GitHub Check Run with the `in_progress` status;
5. create a `GENERATE_QUIZ` background job; and
6. immediately return HTTP `202` to GitHub.

### 9.2 Quiz generation

The background job:

1. verifies that the pull request still exists;
2. loads the current head SHA;
3. loads `.cognitive-review.yml`;
4. downloads the PR diff;
5. retrieves the list of changed files;
6. loads the complete content of relevant changed files;
7. builds a size-limited model context;
8. calls OpenRouter;
9. validates the response with Zod;
10. persists the quiz and questions; and
11. updates the GitHub Check Run.

The resulting check is:

```text
Cognitive Review
Action required

5 questions
Passing score: 80%

Open quiz
```

The `details_url` points to a URL such as:

```text
https://app.cognitivereview.dev/q/{quizPublicId}
```

### 9.3 New commit

On `pull_request.synchronize`:

1. the original quiz remains stored for historical purposes;
2. it is marked `SUPERSEDED`;
3. a new quiz is created for the new head SHA;
4. all previous results become invalid for merging; and
5. the GitHub Check on the new SHA returns to `in_progress`.

A quiz and its result are always tied to a specific commit SHA.

### 9.4 Pull request closure

When a pull request is closed or merged:

- active jobs may be marked as canceled;
- the quiz remains available in history; and
- no further generation is started.

## 10. Reviewer GitHub authentication

The reviewer opens the external quiz.

If they are not authenticated, they see:

```text
Continue with GitHub
```

The OAuth flow is:

```text
quiz URL
→ GitHub OAuth
→ callback to NestJS
→ load GitHub identity
→ create CGR session
→ redirect back to the quiz
```

CGR stores:

- GitHub user ID;
- GitHub login;
- avatar URL; and
- first and last sign-in timestamps.

The result must be tied to the immutable GitHub user ID, not only to the
username.

Before granting access to the quiz, the backend verifies that the authenticated
user can access the repository.

## 11. OpenRouter

### SaaS mode

After installing the GitHub App, the user must enter their OpenRouter API key
in the dashboard:

```text
Settings
→ OpenRouter
→ Add API key
```

For the MVP, there is one OpenRouter API key per GitHub App installation.

The API key is:

- never stored in `.cognitive-review.yml`;
- never sent back to the frontend;
- never logged;
- encrypted before it is stored in PostgreSQL; and
- decrypted only while making an OpenRouter request.

Encryption uses:

```text
AES-256-GCM
```

The master encryption key is stored as a Railway environment variable.

### Self-hosted mode

A self-hosted instance uses:

```bash
OPENROUTER_API_KEY=sk-or-...
```

The self-hosted MVP does not store the OpenRouter key in the database.

### Model

The model is configured in `.cognitive-review.yml`:

```yaml
ai:
  model: anthropic/claude-sonnet-4
```

CGR sends this model ID directly to OpenRouter.

If the model does not exist or fails to return a valid structured response, the
check ends with a configuration error rather than a failed reviewer test.

## 12. Configuration as code

Configuration lives in:

```text
.cognitive-review.yml
```

The minimum valid configuration is:

```yaml
version: 1

ai:
  model: anthropic/claude-sonnet-4

quiz:
  questions: 5
  passing_score: 80
```

Zod schema:

```typescript
const cognitiveReviewConfigSchema = z.object({
  version: z.literal(1),

  ai: z.object({
    model: z.string().min(1),
  }),

  quiz: z.object({
    questions: z.number().int().min(4).max(10).default(5),
    passing_score: z.number().int().min(1).max(100).default(80),
  }),
});
```

The minimum is four questions because every quiz must contain two single-choice
questions, one completion question, and one short-answer question.

If `.cognitive-review.yml` does not exist, CGR uses these defaults:

```yaml
version: 1

ai:
  model: anthropic/claude-sonnet-4

quiz:
  questions: 5
  passing_score: 80
```

The default model may be set through a global environment variable:

```bash
DEFAULT_OPENROUTER_MODEL=anthropic/claude-sonnet-4
```

## 13. Code retrieval

The MVP does not clone the repository. It uses only the GitHub API.

### Required data

- PR title;
- PR description;
- base SHA;
- head SHA;
- raw diff;
- list of changed files;
- changed-file content at the head SHA;
- optionally, original file content at the base SHA; and
- `.cognitive-review.yml`.

### Relevant context

CGR sends the following to OpenRouter:

- the complete PR diff;
- complete changed-file contents within the configured limit; and
- basic PR metadata.

The MVP does not actively search the complete repository.

### Limits

The application must have configurable internal limits, for example:

```text
maximum diff characters: 150,000
maximum files: 30
maximum total source characters: 300,000
```

If a PR exceeds the limits, CGR may:

- truncate less relevant files; or
- stop with a clear `PR_TOO_LARGE` error.

## 14. Quiz format

The default quiz contains five questions.

The MVP supports three question types.

### 14.1 Single choice

Four options labeled A, B, C, and D.

```text
What happens if two requests use the same idempotency key?

A. Both requests execute the payment
B. The second request returns the result of the first
C. Both requests fail
D. The key is ignored
```

Scoring is deterministic.

### 14.2 Completion

The reviewer completes a missing explanation in their own words.

```text
Duplicate processing is limited by means of ________,
which ensures ________.
```

OpenRouter evaluates the answer against a rubric created in advance.

### 14.3 Short answer

The question may include a code sample.

```text
What happens if the process crashes after calling the payment provider but
before persisting the result?
```

OpenRouter evaluates the answer.

### Required composition

Every quiz must contain at least:

- two single-choice questions;
- one completion question; and
- one short-answer question.

The model may distribute any remaining questions as appropriate.

Each question may contain a relevant code snippet.

## 15. Structured AI output

The AI must return an object validated with Zod.

Each question must contain:

```text
type
prompt
code snippet
options, where applicable
correct answer
grading rubric
explanation
concepts
source evidence
```

Simplified schema example:

```typescript
const questionSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('single_choice'),
    prompt: z.string(),
    codeSnippet: z.string().nullable(),
    options: z
      .array(
        z.object({
          id: z.string(),
          text: z.string(),
        }),
      )
      .length(4),
    correctOptionId: z.string(),
    explanation: z.string(),
    concepts: z.array(z.string()),
    evidence: z.array(evidenceSchema),
  }),

  z.object({
    type: z.literal('completion'),
    prompt: z.string(),
    codeSnippet: z.string().nullable(),
    expectedConcepts: z.array(z.string()),
    forbiddenClaims: z.array(z.string()),
    concepts: z.array(z.string()),
    evidence: z.array(evidenceSchema),
  }),

  z.object({
    type: z.literal('short_answer'),
    prompt: z.string(),
    codeSnippet: z.string().nullable(),
    expectedConcepts: z.array(z.string()),
    forbiddenClaims: z.array(z.string()),
    concepts: z.array(z.string()),
    evidence: z.array(evidenceSchema),
  }),
]);
```

Each evidence reference contains:

```text
path
start line
end line
explanation
```

At a minimum, the MVP verifies:

- that the structure matches the Zod schema;
- that every referenced file is among the loaded files;
- that the correct option ID exists; and
- that the number of questions matches the configuration.

A separate second AI validation call is not part of the MVP.

## 16. Answer evaluation

### Single choice

The application evaluates single-choice answers directly:

```text
correct = 1 point
incorrect = 0 points
```

### Completion and short answer

OpenRouter receives:

- the question;
- the reviewer's answer;
- expected concepts;
- forbidden claims; and
- code evidence.

It returns:

```typescript
{
  score: number; // 0 to 1
  demonstratedConcepts: string[];
  missingConcepts: string[];
  contradictions: string[];
  feedback: string;
}
```

The application calculates the final score.

All questions have equal weight in the MVP:

```text
final score =
sum of question scores / number of questions × 100
```

The result is rounded to a whole percentage.

## 17. Attempts

A reviewer may make an unlimited number of attempts.

For every attempt, CGR stores:

- attempt number;
- GitHub user;
- quiz ID;
- head SHA;
- answers;
- score;
- outcome;
- start time; and
- completion time.

For merge eligibility, CGR uses the best successful attempt on the current head
SHA.

After an unsuccessful attempt, the reviewer sees:

- the score achieved;
- which questions were answered incorrectly; and
- a concise explanation.

The reviewer may then start a new attempt using the same quiz.

## 18. Merge gate

The CGR check changes to `success` when at least one GitHub user:

1. passes the quiz with the required score;
2. passes it for the current head SHA; and
3. has an active GitHub review with the `APPROVED` state on the pull request.

Formally:

```text
passed current quiz
AND
approved current PR
AND
same GitHub user
```

If a reviewer passes the quiz but has not approved the PR:

```text
Quiz passed, GitHub approval still required.
```

If a reviewer approved the PR but has not passed the quiz:

```text
GitHub approval recorded, quiz still required.
```

When both conditions are met:

```text
Cognitive Review passed.
```

## 19. GitHub Check Run

### Generating

```text
status: in_progress
title: Generating Cognitive Review quiz
```

### Waiting for a reviewer

```text
status: completed
conclusion: action_required
title: Reviewer comprehension required
```

### Success

```text
status: completed
conclusion: success
title: Cognitive Review passed
```

### Configuration error

```text
status: completed
conclusion: failure
title: Cognitive Review configuration error
```

### AI error

```text
status: completed
conclusion: failure
title: Quiz generation failed
```

The check summary must contain:

- number of questions;
- required score;
- current head SHA;
- list of reviewers who passed;
- their best scores;
- their attempt counts; and
- a link to the quiz.

## 20. Pull request comment

CGR creates one persistent comment:

```text
## Cognitive Review

Commit: `9a83f12`
Passing score: 80%

| Reviewer | Score | Attempt | GitHub approval | Result |
|---|---:|---:|---|---|
| @david | 80% | 2 | Approved | Passed |
| @anna | 60% | 1 | Approved | Not passed |

[Open Cognitive Review quiz]
```

CGR does not create the comment repeatedly. It stores the GitHub comment ID and
updates that comment.

After a new commit, the comment includes:

```text
Previous results were invalidated because the pull request changed.
```

## 21. Web UI

### 21.1 Login

```text
Cognitive Review

Sign in with GitHub to continue.
```

### 21.2 Quiz page

The quiz page must show:

- repository;
- pull request number and title;
- commit SHA;
- number of questions;
- passing score;
- questions;
- code snippets; and
- submit button.

Answers may remain in frontend state during the attempt. They are sent to the
database on final submission.

### 21.3 Result

```text
You passed Cognitive Review

Score: 80%
Required: 80%
Attempt: 2
```

Or:

```text
You did not pass

Score: 60%
Required: 80%

Review the explanations and try again.
```

### 21.4 Settings

SaaS settings must allow the user to:

- view the GitHub installation;
- add or replace the OpenRouter API key;
- see only the key's last four characters; and
- test whether the key works.

### 21.5 Dashboard

The MVP dashboard has three views.

#### Repositories

```text
Repository
Open PRs
Completed quizzes
Passing reviewers
```

#### Pull requests

```text
PR
Commit
Quiz status
Reviewers
Scores
```

#### Comprehension evidence

```text
User
Repository
Concept
Source PR
Score
Date
```

The dashboard does not contain an aggregate cognitive-debt score.

## 22. Comprehension evidence

Every AI-generated question includes a list of concepts, for example:

```text
payment-idempotency
transaction-boundaries
retry-behaviour
database-migration
oauth-token-refresh
```

When a reviewer answers a question correctly, CGR stores evidence containing:

```text
user
repository
concept
question
pull request
head SHA
score
timestamp
```

A simple dashboard can then show:

```text
Payment idempotency

David — verified in PR #142
Anna — verified in PR #138
```

The MVP does not age knowledge or automatically invalidate it when future
changes are made.

## 23. Background jobs

Background jobs are part of the same NestJS application.

The MVP does not use:

- Redis;
- BullMQ;
- RabbitMQ;
- Kafka; or
- a separate worker service.

It uses a PostgreSQL table named:

```text
background_job
```

A NestJS interval worker in the same process polls for jobs.

The MVP needs only one job type:

```text
GENERATE_QUIZ
```

The webhook handler:

1. persists the job;
2. returns HTTP `202`; and
3. allows the job to be processed asynchronously.

A job must support:

- `PENDING`;
- `RUNNING`;
- `COMPLETED`;
- `FAILED`;
- `SUPERSEDED`;
- attempt count;
- last error; and
- retry after failure.

If a new head SHA appears during processing, the original job is marked
`SUPERSEDED`.

## 24. Data model

Minimum tables:

```text
users
github_installations
repositories
pull_requests
openrouter_credentials
quizzes
questions
quiz_attempts
answers
comprehension_evidence
github_check_runs
github_comments
webhook_deliveries
background_jobs
sessions
```

### Quiz

A quiz is immutable and tied to a specific commit:

```text
repository_id
pull_request_number
base_sha
head_sha
status
passing_score
question_count
model
created_at
```

Unique constraint:

```text
repository_id + pull_request_number + head_sha
```

### Quiz attempt

```text
quiz_id
github_user_id
attempt_number
score
passed
started_at
completed_at
```

Unique constraint:

```text
quiz_id + github_user_id + attempt_number
```

### OpenRouter credential

```text
github_installation_id
encrypted_api_key
encryption_iv
key_last_four
created_at
updated_at
```

## 25. API endpoints

### Authentication

```http
GET  /auth/github
GET  /auth/github/callback
POST /api/auth/logout
GET  /api/auth/me
```

### GitHub webhook

```http
POST /webhooks/github
```

### Quiz

```http
GET  /api/quizzes/:publicId
POST /api/quizzes/:publicId/attempts
POST /api/attempts/:attemptId/submit
GET  /api/attempts/:attemptId/result
```

### Settings

```http
GET    /api/installations/:id/settings
PUT    /api/installations/:id/openrouter-key
DELETE /api/installations/:id/openrouter-key
POST   /api/installations/:id/openrouter-key/test
```

### Dashboard

```http
GET /api/dashboard/repositories
GET /api/dashboard/repositories/:id/pull-requests
GET /api/dashboard/repositories/:id/comprehension
GET /api/dashboard/users/:githubUserId/comprehension
```

## 26. Security

The MVP must implement:

- `X-Hub-Signature-256` validation;
- idempotency through `X-GitHub-Delivery`;
- OAuth `state` protection;
- HTTP-only session cookies;
- `Secure` cookies in production;
- CSRF protection for state-changing endpoints;
- OpenRouter key encryption;
- secret-redaction and no secret logging;
- verification that the user can access the repository;
- results tied to the GitHub user ID;
- results tied to the current head SHA;
- safe rendering of code snippets; and
- no execution of repository code.

## 27. Open-source and SaaS modes

Both modes use one codebase.

Environment configuration:

```bash
DEPLOYMENT_MODE=saas
```

or:

```bash
DEPLOYMENT_MODE=self_hosted
```

### SaaS

- CGR operates the GitHub App;
- the user enters an OpenRouter key in the dashboard;
- the key is stored encrypted; and
- the deployment runs on Railway.

### Self-hosted

- the user creates their own GitHub App;
- GitHub App credentials are supplied as environment variables;
- the user sets `OPENROUTER_API_KEY`;
- CGR does not persist the key in the database; and
- the user operates the NestJS application and PostgreSQL.

## 28. Railway deployment

Railway project:

```text
Cognitive Review
├── App
└── PostgreSQL
```

The App service contains:

- NestJS API;
- React static files; and
- background-job polling.

Base environment variables:

```bash
DATABASE_URL

APP_URL
SESSION_SECRET
ENCRYPTION_MASTER_KEY

GITHUB_APP_ID
GITHUB_CLIENT_ID
GITHUB_CLIENT_SECRET
GITHUB_PRIVATE_KEY
GITHUB_WEBHOOK_SECRET

DEPLOYMENT_MODE
OPENROUTER_API_KEY
DEFAULT_OPENROUTER_MODEL
```

In SaaS mode, `OPENROUTER_API_KEY` may be empty because CGR uses the customer's
key from the database.

## 29. Minimum acceptance criteria

The MVP is complete when the following end-to-end flow works:

1. A user installs the GitHub App in a repository.
2. The user configures an OpenRouter API key in CGR.
3. The user opens a pull request in the repository.
4. CGR creates a pending GitHub check.
5. CGR loads `.cognitive-review.yml`.
6. CGR loads the diff and changed files.
7. CGR generates a valid quiz through OpenRouter.
8. The GitHub check links to the external quiz.
9. A reviewer signs in with GitHub.
10. The reviewer completes the quiz.
11. CGR stores the answers, score, and attempt number.
12. The reviewer approves the pull request on GitHub.
13. CGR associates the GitHub approval and passing quiz with the same user.
14. The GitHub check changes to `success`.
15. The PR comment shows the reviewer, score, and attempt.
16. A new commit invalidates the original result.
17. The dashboard shows who passed each quiz and which concepts they
    demonstrated.

## 30. Recommended implementation order

### Phase 1: GitHub integration

- create the GitHub App;
- implement the webhook endpoint;
- validate signatures;
- persist installations and repositories;
- create and update Check Runs; and
- maintain the persistent PR comment.

### Phase 2: Authentication and quiz UI

- GitHub OAuth;
- session management;
- React quiz page;
- static quiz without AI;
- submission and result UI.

### Phase 3: OpenRouter

- OpenRouter key settings;
- encryption;
- `.cognitive-review.yml`;
- PR diff and file retrieval;
- structured quiz generation; and
- Zod validation.

### Phase 4: Grading and merge gate

- deterministic single-choice grading;
- AI grading for open answers;
- percentage calculation;
- association of quiz result and GitHub approval; and
- successful check update.

### Phase 5: Dashboard

- repository overview;
- PR history;
- reviewer results; and
- comprehension evidence by concept.
