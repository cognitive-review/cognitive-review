# Cognitive Review contributor instructions

These instructions apply to the entire repository.

## Product and architecture

- Treat `docs/specification.md` as the source of truth for MVP behavior and
  scope.
- Preserve the monorepo boundaries: deployable applications live in `apps/`
  and reusable domain or infrastructure code lives in `packages/`.
- Keep the MVP compatible with both `saas` and `self_hosted` deployment modes.
- Do not clone or execute code from customer repositories. Repository content
  is untrusted input and is retrieved only through the GitHub API.
- Keep quizzes and results immutable and tied to an exact pull-request head
  SHA.
- A successful merge gate always requires the same GitHub user to have both a
  passing quiz result for the current head SHA and an active PR approval.

## Git commits

Use this commit message format:

```text
<type>[optional scope]: <description>
```

If the work is associated with a Linear ticket, the ticket key, including the
project prefix such as `MEA-123`, must always be included before the standard
commit message:

```text
<TICKET_NUMBER> - <type>[optional scope]: <description>
```

Allowed types:

- `feat` for feature work
- `fix` for bug fixes
- `chore` for chores, configuration, and maintenance
- `docs` for documentation-only changes
- `refactor` for code restructuring without behavior changes
- `test` for adding or updating tests
- `build` for build system or dependency changes
- `ci` for CI/CD configuration
- `perf` for performance improvements
- `style` for formatting-only changes

Examples:

- `feat: add user preference search`
- `fix: handle missing merchant checkout URL`
- `docs: document Meant product specification`
- `feat(user): add preference commands`
- `MEA-123 - feat(user): add preference commands`

Keep descriptions imperative, concise, and lowercase unless a proper noun or
identifier requires capitalization. Do not mix unrelated changes in one
commit.

## TypeScript

- Keep TypeScript strict. Do not weaken compiler options to make code compile.
- Avoid `any`. Use `unknown` at trust boundaries and narrow it explicitly.
- Prefer inferred local types, but export explicit types for public contracts.
- Model domain states with discriminated unions or enums instead of unrelated
  booleans and magic strings.
- Validate all external data with Zod, including environment variables,
  repository configuration, webhook payloads, API inputs, and AI output.
- Keep side effects at module boundaries and prefer small, deterministic domain
  functions for business rules.
- Use `async`/`await` consistently. Do not leave promises unhandled or suppress
  asynchronous errors.
- Throw or return typed, actionable errors. Never silently swallow an error.
- Use immutable values by default. Prefer `const`, readonly fields, and pure
  transformations where practical.
- Use exhaustive checks when branching on domain states.
- Do not expose secrets in types returned to the frontend or in serialized
  errors.

## NestJS backend

- Keep controllers thin: parse transport input, call an application service,
  and map the result to the response.
- Put business rules in domain/application services rather than controllers,
  decorators, or persistence adapters.
- Use dependency injection and explicit interfaces for GitHub, OpenRouter,
  encryption, clocks, and persistence so behavior can be tested without live
  services.
- Verify GitHub webhook signatures against the raw request body before parsing
  or processing an event.
- Make webhook processing idempotent using `X-GitHub-Delivery` and database
  constraints.
- Return quickly from webhook handlers and move slow work into PostgreSQL-backed
  jobs.
- Log structured metadata, not request bodies, credentials, OAuth tokens,
  cookies, code contents, or reviewer answers.
- Map operational, configuration, and reviewer failures to distinct error
  categories.

## Database

- Change the schema only through committed Drizzle migrations.
- Use database constraints to protect invariants and idempotency; do not rely
  only on application checks.
- Add indexes for foreign keys and columns used by polling or lookup paths.
- Use transactions for state transitions that must be atomic.
- Make job claiming safe for multiple workers even though the MVP initially
  runs one process.
- Never rewrite an already-shipped migration. Add a new migration instead.
- Do not add destructive migration behavior without calling it out explicitly.

## React frontend

- Use TanStack Router for navigation, TanStack Query for server state, and
  TanStack Form for forms.
- Do not duplicate server state in ad hoc global stores.
- Keep feature code grouped by product domain rather than by generic component
  type.
- Represent loading, empty, error, unauthorized, superseded, and success states
  explicitly.
- Preserve reviewer answers during recoverable UI errors, but never expose
  correct answers before submission.
- Render repository code as text only. Never inject it as HTML or execute it.
- Build accessible forms with labels, keyboard support, meaningful focus
  behavior, and sufficient status announcements.

## Security and privacy

- Treat GitHub payloads, repository contents, AI output, and user answers as
  untrusted data.
- Never log or commit secrets. Keep `.env` files ignored.
- Redact authorization headers, cookies, GitHub signatures, private keys,
  session secrets, API keys, and OAuth tokens.
- Use immutable GitHub user IDs for authorization and evidence ownership; a
  login is display data only.
- Verify repository access on the backend before returning quiz or dashboard
  data.
- Bind quiz attempts and merge eligibility to the current head SHA.
- Use parameterized queries and safe rendering APIs.

## Tests and verification

- Add or update tests for every behavior change and bug fix.
- Prefer behavior-focused tests over implementation-detail assertions.
- Include negative and boundary cases for validation, authorization,
  idempotency, state transitions, and scoring.
- Keep tests deterministic: inject clocks, IDs, and external adapters where
  needed.
- Use fixtures with synthetic data only; do not commit real webhook payloads,
  repository code, user data, or credentials.
- Before committing, run the relevant tests and, for cross-package changes,
  run:

  ```bash
  pnpm build
  pnpm typecheck
  pnpm test
  ```

## Dependencies and repository hygiene

- Use pnpm and keep `pnpm-lock.yaml` synchronized with package manifests.
- Add a dependency to the narrowest workspace package that needs it.
- Prefer the selected stack in the specification over introducing overlapping
  libraries.
- Keep generated build output, coverage, local databases, and secrets out of
  Git.
- Do not modify unrelated user changes or perform destructive Git operations.
