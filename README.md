<p align="center">
  <img src="docs/assets/cognitive-review-logo.png" alt="Cognitive Review" width="720" />
</p>

<p align="center">
  <strong>Know what you merge.</strong><br />
  Prove that a human understands a pull request before it reaches production.
</p>

## What is Cognitive Review?

AI makes it possible to ship software faster than ever, but generated code can
reach production without anyone developing a deep understanding of how it
works. Cognitive Review (CGR) adds a comprehension gate to GitHub pull
requests.

When a pull request is opened or updated, CGR analyzes its changes, generates a
short quiz, and asks a reviewer to demonstrate that they understand the change.
The GitHub check passes only when the same reviewer has passed the quiz for the
current commit and approved the pull request.

> Git blame shows who wrote the code. Cognitive Review shows who proved they
> understand it.

## Project status

Cognitive Review is at the beginning of MVP development. The repository
currently contains the application foundation and the complete
[MVP specification](docs/specification.md).

## How it will work

1. Install the Cognitive Review GitHub App.
2. Open or update a pull request.
3. CGR fetches the diff and relevant changed files through the GitHub API.
4. OpenRouter generates a structured, evidence-backed quiz.
5. A reviewer signs in with GitHub and completes the quiz.
6. CGR combines the passing result with that reviewer's GitHub approval.
7. The required `Cognitive Review` check succeeds and the PR can be merged.

Every quiz and result is tied to the pull request's exact head commit. A new
commit invalidates the previous result.

## Configuration

Repository owners can configure the model and quiz policy as code:

```yaml
# .cognitive-review.yml
version: 1

ai:
  model: anthropic/claude-sonnet-4

quiz:
  questions: 5
  passing_score: 80
```

The MVP supports 4–10 questions. Every quiz includes at least two
single-choice questions, one completion question, and one short-answer
question.

## Technology

- NestJS and TypeScript backend
- React and Vite frontend
- TanStack Router, Query, and Form
- PostgreSQL with Drizzle ORM
- GitHub App integration through Octokit
- OpenRouter through AI SDK Core
- pnpm workspaces
- Railway for the hosted deployment

## Repository structure

```text
apps/
  api/                     NestJS API and background worker
  web/                     React/Vite web application
packages/
  database/                Database schema and persistence
  contracts/               Shared API contracts
  config/                  Runtime and repository configuration
  github/                  GitHub App integration
  quiz-engine/             Quiz generation and grading
  repository-analysis/     Pull request context construction
docs/
  specification.md         Complete MVP specification
```

## Local development

Requirements:

- Node.js 22 or newer
- pnpm 10 or newer
- Docker with Docker Compose

Install dependencies and start both applications:

```bash
pnpm install
cp .env.example .env
docker compose up -d postgres
pnpm db:migrate
pnpm dev
```

The web application runs at `http://localhost:5173`. The API runs at
`http://localhost:3000`, with its health endpoint at
`http://localhost:3000/api/health`.

The database-backed readiness endpoint is available at
`http://localhost:3000/api/health/ready`.

See the [local development guide](docs/development.md) for database setup,
service addresses, and environment-safety notes.

Useful commands:

```bash
pnpm quality
pnpm format
pnpm lint
pnpm build
pnpm typecheck
pnpm test
pnpm db:check
pnpm db:migrate
pnpm dev:api
pnpm dev:web
```

## Deployment modes

One codebase supports two modes:

- **SaaS:** CGR operates the GitHub App; every installation supplies an
  encrypted OpenRouter API key through the dashboard.
- **Self-hosted:** the operator supplies their own GitHub App credentials and
  `OPENROUTER_API_KEY` through environment variables.

See the [MVP specification](docs/specification.md) for the product behavior,
architecture, security requirements, data model, API, and acceptance criteria.

## License

Cognitive Review is licensed under the
[GNU Affero General Public License v3.0 only](LICENSE) (`AGPL-3.0-only`).
