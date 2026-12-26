# Deployment and Setup Guide

## Local development

### Requirements

- Node.js 20+
- pnpm 9+
- Docker Compose

### Configure environment

Copy the template and set a private JWT signing secret:

```bash
cp .env.example .env
```

Set `JWT_SECRET` to a randomly generated value with at least 32 characters. Do not use a repository example value in a real environment.

### Start infrastructure

```bash
docker compose up -d postgres redis
```

The default Compose database credentials are intended only for local development. Change them if the environment is reachable by anyone else.

### Install and run

```bash
pnpm install
pnpm --filter shared build
pnpm dev:api
pnpm dev:worker
pnpm dev:web
```

Open the dashboard at `http://localhost:3001` and create a user account. API documentation is at `http://localhost:3000/docs`.

## Docker Compose full stack

Set `JWT_SECRET` in `.env`, then run:

```bash
docker compose up --build
```

- Dashboard: `http://localhost:3001`
- API: `http://localhost:3000`
- Swagger: `http://localhost:3000/docs`
- PostgreSQL: `localhost:5432`
- Redis: `localhost:6379`

The API and worker both require the same PostgreSQL and Redis services. Redis is not mocked or replaced by an in-memory fallback.

## AI configuration

To enable AI diagnostics and the operations assistant, configure these variables for the API service:

```env
OPENAI_API_KEY=your-provider-api-key
OPENAI_BASE_URL=https://api.openai.com/v1
OPENAI_MODEL=gpt-4o-mini
AI_REQUEST_TIMEOUT_MS=30000
```

`OPENAI_BASE_URL` can point to another OpenAI-compatible provider. Keep the key server-side; never configure it as a `NEXT_PUBLIC_*` variable.

## Cloud deployment

Deploy the API, worker and web app as separate services. The API and worker must share a database and Redis endpoint. The worker is a required process for job execution; deploying only the API and dashboard will not process queued jobs.

### API service

- Build: `pnpm install --frozen-lockfile && pnpm --filter shared build && pnpm --filter api build`
- Start: `pnpm --filter api start`
- Required environment: `NODE_ENV=production`, `DATABASE_URL`, `DATABASE_SSL`, `REDIS_URL`, `JWT_SECRET`, `PORT`
- Optional environment: `OPENAI_API_KEY`, `OPENAI_BASE_URL`, `OPENAI_MODEL`, `CORS_ORIGIN`

### Worker service

- Build: `pnpm install --frozen-lockfile && pnpm --filter shared build && pnpm --filter worker build`
- Start: `pnpm --filter worker start`
- Required environment: `NODE_ENV=production`, `DATABASE_URL`, `DATABASE_SSL`, `REDIS_URL`

### Web service

- Build the `apps/web` workspace with `NEXT_PUBLIC_API_URL` set to the public API origin at build time.
- Do not append `/api/v1`; the frontend constructs the versioned API routes.

The included `render.yaml` describes an API and worker service. It expects you to provide managed database and Redis URLs. The worker service uses a paid Render worker plan.

## Database schema warning

TypeORM schema synchronization is enabled by default for local development and disabled in production. This repository does not yet include a complete migration history. Before production deployment, generate, review and apply database migrations for all entities, including the `job_executions.resultJson` column and the `CANCELLED` job status support. Do not enable automatic schema synchronization against a production database containing important data.

## Validation

```bash
pnpm test
pnpm build
```

Before a public deployment, also test authentication, organization isolation, worker crash recovery, duplicate delivery, retry timing, cancellation races, database backups and provider outages against disposable infrastructure.
