# Distributed Job Scheduler

A TypeScript monorepo for scheduling and executing background work across multiple worker processes. The platform combines a NestJS API, BullMQ/Redis, a PostgreSQL or MySQL database, a Next.js operations dashboard, and an optional OpenAI-compatible LLM integration.

## Capabilities

- **Job orchestration:** immediate, delayed and scheduled job submission, queue priorities, idempotency keys, retry policies and a dead-letter queue.
- **Distributed workers:** worker registration, heartbeats, dynamic queue discovery, configurable concurrency and graceful shutdown.
- **Explicit task handlers:** workers execute allow-listed handlers instead of evaluating arbitrary submitted code. Built-in handlers are `ECHO`, `TRANSFORM_JSON` and `AGGREGATE_NUMBERS`.
- **Execution history:** per-attempt status, duration, error information and structured result JSON.
- **Organizations and access control:** password-hashed accounts, signed JWTs, organization membership and role checks.
- **Telemetry:** queue metrics are derived from recorded execution data; empty periods are represented as zero rather than fabricated sample values.
- **AI operations assistant:** optional OpenAI-compatible chat completion integration for job failure diagnosis and scheduler operations questions.
- **Dashboard:** jobs, queues, workers, dead-letter queue, logs, analytics and operational views.

## Architecture

```text
Next.js dashboard
       |
       v
NestJS API  <------> PostgreSQL / MySQL
   |                    ^
   |                    |
   +---- Redis/BullMQ --+---- Worker processes
   |                         |
   +---- AI provider         +---- TaskHandlerRegistry
          (optional)                |
                              execution records / logs
```

The API and worker share the database and Redis. Redis is required for distributed queue coordination; the application deliberately does not silently fall back to an in-memory Redis mock.

## Requirements

- Node.js 20 or newer
- pnpm 9 or newer
- Docker and Docker Compose (recommended for local PostgreSQL and Redis)
- PostgreSQL 14+ or MySQL 8+
- Redis 6.2+
- An LLM API key only if AI features are required

## Quick start

1. Copy the environment template:

   ```bash
   cp .env.example .env
   ```

2. Set a unique `JWT_SECRET` with at least 32 characters. Do not use the example value in a real deployment.

3. Start the local infrastructure:

   ```bash
   docker compose up -d postgres redis
   ```

4. Install dependencies and build the shared package:

   ```bash
   pnpm install
   pnpm --filter shared build
   ```

5. Start the API, worker and dashboard in separate terminals:

   ```bash
   pnpm dev:api
   pnpm dev:worker
   pnpm dev:web
   ```

6. Open the dashboard at `http://localhost:3001`. Create an account through the sign-up page. There are no built-in demo credentials.

API documentation is available at `http://localhost:3000/docs`.

To build all packages:

```bash

pnpm build
```

## Environment configuration

| Variable | Purpose | Required |
|---|---|---|
| `DATABASE_URL` | PostgreSQL or MySQL connection URL | Yes |
| `REDIS_URL` | Redis URL; takes precedence over host/port | Yes, or set host/port |
| `REDIS_HOST` / `REDIS_PORT` | Redis connection details | Yes, unless `REDIS_URL` is set |
| `JWT_SECRET` | HS256 signing secret, minimum 32 characters | Yes |
| `OPENAI_API_KEY` | LLM provider key | Only for AI |
| `OPENAI_BASE_URL` | OpenAI-compatible API base URL; defaults to OpenAI | No |
| `OPENAI_MODEL` | Model identifier; defaults to `gpt-4o-mini` | No |
| `AI_REQUEST_TIMEOUT_MS` | LLM request timeout | No |
| `CORS_ORIGIN` | Comma-separated dashboard origin allowlist | Recommended in production |
| `TYPEORM_SYNCHRONIZE` | Explicitly control TypeORM schema synchronization in non-production | No |

Never commit `.env` files or provider credentials. The LLM key is read only by the API server and is never sent to the browser.

## Task handler model

A submitted job has a scheduling `type` (for example `IMMEDIATE` or `DELAYED`) and a payload containing a `taskType` that selects the worker handler. Example payload:

```json
{
  "taskType": "AGGREGATE_NUMBERS",
  "values": [4, 8, 15, 16, 23, 42],
  "timeoutMs": 30000
}
```

The worker registry currently includes:

- `ECHO`: returns the received payload.
- `TRANSFORM_JSON`: returns the payload keys and serialized representation.
- `AGGREGATE_NUMBERS`: validates and summarizes a numeric array.

To add an application-specific handler, register it in `apps/worker/src/task-handler.registry.ts`. Handlers receive the payload and a context containing the job ID, attempt number and an `AbortSignal` for cooperative timeout handling. Do not add arbitrary `eval`, shell execution or unrestricted code execution for user-supplied payloads. Add input schemas and tests for every production handler.

## AI integration

The AI module uses an OpenAI-compatible Chat Completions endpoint. Set `OPENAI_API_KEY`; optionally set `OPENAI_BASE_URL` and `OPENAI_MODEL` for a compatible provider.

Endpoints (JWT protected):

- `GET /api/v1/health` — checks database and Redis connectivity.
- `POST /api/v1/jobs/:jobId/cancel` — cancels a queued, scheduled or retrying job.
- `GET /api/v1/ai/status` — reports whether the provider is configured.
- `POST /api/v1/ai/assistant` — accepts `{ "question": "..." }` and returns an LLM answer.
- `GET /api/v1/ai/jobs/:jobId/summary` — diagnoses a job using its execution history.

The failure-analysis prompt treats job payloads and logs as untrusted input and asks the model to separate evidence from recommendations. The AI module does not execute model-generated actions or expose unrestricted database tools. Job payload and log excerpts are sent to the configured external LLM provider for diagnosis; do not include credentials or sensitive personal data in those fields. AI is optional; ordinary scheduling does not require an LLM provider.

## Security and operational notes

- Authentication uses JWT signature and expiry verification. Set a high-entropy secret and rotate it if exposed.
- Passwords are stored using bcrypt hashes. Demo login bypasses and hardcoded admin seeding have been removed.
- Organization role checks require an authenticated membership and verify project, queue and job route resources against the active organization.
- Set `CORS_ORIGIN` to explicit trusted origins in production.
- Redis is a required dependency; API and worker startup fail when it is unavailable.
- TypeORM schema synchronization is enabled for local development by default and disabled in production. This repository does not yet include a complete migration history; create and review migrations before production rollout rather than enabling schema synchronization against production data.
- Job handlers are trusted application code. Do not register handlers that execute arbitrary user-provided scripts.
- The worker timeout prevents the scheduler from waiting indefinitely, but JavaScript promises cannot forcibly terminate a handler that ignores cancellation. Long-running handlers should implement cooperative cancellation or run in an isolated process.
- Configure TLS, database backups, Redis persistence, secret management, rate limiting and monitoring in a real deployment.

## Portfolio and benchmarking

See [`docs/resume_project_summary.md`](docs/resume_project_summary.md) for an accurate project description, resume bullet examples and benchmark measurements to collect. Do not add unmeasured performance claims to a resume.

## Tests and quality checks

```bash
pnpm test
pnpm build
```

Run integration tests against disposable PostgreSQL and Redis services before deployment. Validate concurrency, worker crash recovery, retry scheduling, duplicate delivery, tenant isolation and provider failure handling under load. The included test suite is not a substitute for production load or security testing.

## Deployment

The Dockerfiles build the API, worker and web applications separately. Configure the same database and Redis endpoints for API and worker. Set `JWT_SECRET` through the deployment platform's secret manager. Set `NEXT_PUBLIC_API_URL` at web build time to the publicly reachable API origin. Provide `OPENAI_API_KEY` only to the API service when AI is enabled.

Do not deploy with the sample environment values. Use managed database/Redis services with backups, private networking and TLS where available.
