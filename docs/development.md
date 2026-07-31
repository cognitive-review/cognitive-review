# Local development

This guide describes the local foundation required to run Cognitive Review.
The hosted SaaS and self-hosted application use the same codebase.

## Requirements

- Node.js 22 or newer
- pnpm 10 or newer
- Docker with Docker Compose

## Initial setup

Install the workspace dependencies and create the local environment file:

```bash
pnpm install
cp .env.example .env
```

The example configuration uses a PostgreSQL instance on port `55432` with a
database named `cognitive_review`. Its credentials are intended for local
development only.

Start PostgreSQL:

```bash
docker compose up -d postgres
```

Check its health:

```bash
docker compose ps postgres
```

After PostgreSQL becomes healthy, apply the committed database migrations and
start the applications:

```bash
pnpm db:migrate
pnpm dev
```

The API validates all required environment variables before it starts. Fill in
the GitHub App and OpenRouter values in the ignored `.env` file; blank example
values are intentionally rejected. `.env.example` is a public template and
must never contain working credentials.

The API uses NestJS configuration namespaces for application, database,
session, GitHub, OpenRouter, and repository-analysis settings. Each consumer
injects only its typed namespace. Zod validates the complete environment before
NestJS creates application services.

## Quality checks

Run the same complete quality gate used by CI before opening a pull request:

```bash
pnpm quality
```

This checks formatting, runs type-aware ESLint with zero warnings allowed,
type-checks every workspace package, runs all tests, and builds all deployable
applications and reusable packages. Use `pnpm format` to apply the repository's
Prettier rules locally.

## Local services

| Service       | Address                                  | Purpose                       |
| ------------- | ---------------------------------------- | ----------------------------- |
| Web           | `http://localhost:5173`                  | React/Vite application        |
| API           | `http://localhost:3000`                  | NestJS API                    |
| API health    | `http://localhost:3000/api/health`       | Runtime health check          |
| API readiness | `http://localhost:3000/api/health/ready` | PostgreSQL connectivity check |
| PostgreSQL    | `localhost:55432`                        | Local persistence             |

## Stopping PostgreSQL

Stop the containers without deleting the persistent database volume:

```bash
docker compose down
```

The `postgres-data` volume is retained. Deleting the volume erases all local
Cognitive Review data and is intentionally not part of the normal development
workflow.

## Environment safety

- Never commit `.env`.
- Do not use the example PostgreSQL password outside local development.
- Never place an OpenRouter key in `.cognitive-review.yml`.
- SaaS OpenRouter keys will be stored encrypted in PostgreSQL.
- Self-hosted instances receive the OpenRouter key through
  `OPENROUTER_API_KEY`.
