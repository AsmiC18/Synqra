# Synqra

**Orchestrate. Automate. Scale.**

Synqra is a distributed background-job orchestration platform built as a TypeScript monorepo. It provides a NestJS API, independent BullMQ workers, PostgreSQL persistence, Redis-backed queues, and a Next.js operations dashboard.

## Capabilities

- Submit immediate, delayed, and future-scheduled jobs.
- Organize work into projects and independently configured queues.
- Execute jobs across separate worker processes with configurable concurrency.
- Apply fixed, linear, or exponential retry policies.
- Record per-attempt execution history, logs, results, and failures.
- Move exhausted jobs to a dead-letter queue and manually requeue them.
- Cancel jobs that have not started running.
- Submit batches and express job dependencies.
- Track worker heartbeats, queue health, and operational metrics.
- Authenticate users with JWTs and scope project, queue, and job access through organization membership and roles.
- Optionally use an OpenAI-compatible LLM provider, including Google Gemini, for the operations assistant.

## Architecture

```mermaid
flowchart LR
  U[Operator] --> WEB[Next.js Dashboard]
  WEB --> API[NestJS API]
  API --> DB[(PostgreSQL)]
  API --> R[(Redis / BullMQ)]
  R --> W1[Worker process A]
  R --> W2[Worker process B]
  W1 --> DB
  W2 --> DB
  API -. optional .-> AI[LLM provider]
```

The API and worker processes share PostgreSQL and Redis. Redis/BullMQ transports queue messages; PostgreSQL stores job state and execution history. Workers execute explicitly registered task handlers rather than arbitrary submitted code.

## Technology

- TypeScript and pnpm workspaces
- NestJS API and worker services
- Next.js dashboard
- PostgreSQL with TypeORM
- Redis and BullMQ
- Socket.IO for live dashboard updates
- Automated service tests and GitHub Actions CI

## Requirements

- Node.js 22
- pnpm 12
- Docker Desktop with Docker Compose
- Windows PowerShell, macOS, or Linux shell

## Run locally (Windows PowerShell)

1. Clone the repository and enter its directory:

   ```powershell
   git clone https://github.com/AsmiC18/Synqra.git
   cd Synqra
   ```

2. Create your local environment file and edit it:

   ```powershell
   Copy-Item .env.example .env
   notepad .env
   ```

   Set `JWT_SECRET` to a unique random value of at least 32 characters. Keep `.env` private and never commit it.

3. Start PostgreSQL and Redis:

   ```powershell
   docker compose up -d postgres redis
   ```

4. Install dependencies and start the API, worker, and dashboard:

   ```powershell
   pnpm install
   pnpm dev
   ```

   Keep this terminal open. The root development command starts all three applications in parallel.

5. Open:

   - Dashboard: http://localhost:3001
   - API Swagger: http://localhost:3000/docs
   - Health check: http://localhost:3000/api/v1/health

Create an account through the dashboard sign-up page. There are no default demo credentials.

### Run services separately

```powershell
pnpm dev:api
pnpm dev:worker
pnpm dev:web
```

### Stop and restart

Stop application processes with Ctrl+C. PostgreSQL and Redis remain running in Docker. To stop infrastructure:

```powershell
docker compose down
```

To remove local database and Redis data as well (destructive):

```powershell
docker compose down -v
```

## Environment variables

| Variable | Purpose |
|---|---|
| `DATABASE_URL` | PostgreSQL connection URL |
| `REDIS_URL` | Redis connection URL |
| `JWT_SECRET` | JWT signing secret; use at least 32 random characters |
| `PORT` | API port (default 3000) |
| `NODE_ENV` | Runtime environment |
| `TYPEORM_SYNCHRONIZE` | Enables TypeORM schema synchronization in development |
| `CORS_ORIGIN` | Comma-separated allowed dashboard origins in production |
| `OPENAI_API_KEY` | Optional provider API key |
| `OPENAI_BASE_URL` | Optional OpenAI-compatible endpoint; defaults to Google's Gemini compatibility endpoint |
| `OPENAI_MODEL` | Optional model name; defaults to `gemini-2.5-flash` |
| `AI_REQUEST_TIMEOUT_MS` | AI request timeout in milliseconds |

AI is optional. Without a provider key, the scheduler and dashboard remain usable. The API reads the key server-side; never expose it through a `NEXT_PUBLIC_*` variable.

## Task handlers

The job's scheduling `type` is separate from the payload's `taskType`. The worker currently registers:

| Handler | Behavior |
|---|---|
| `ECHO` | Returns the received payload |
| `TRANSFORM_JSON` | Returns payload keys, values, and serialized JSON |
| `AGGREGATE_NUMBERS` | Validates and summarizes a numeric array |

Example payload:

```json
{
  "taskType": "AGGREGATE_NUMBERS",
  "values": [4, 8, 15, 16, 23, 42],
  "timeoutMs": 30000
}
```

Add application-specific handlers in `apps/worker/src/task-handler.registry.ts`. Validate payloads at the handler boundary and make long-running handlers honor the provided `AbortSignal`. Do not execute arbitrary JavaScript, shell commands, or user-supplied code.

## API entry points

Swagger at `/docs` contains the complete request and response schemas. Main routes include:

- `POST /api/v1/auth/signup` and `POST /api/v1/auth/login`
- `GET /api/v1/health`
- Organization and project endpoints under `/api/v1/organizations`
- Queue and retry-policy endpoints under `/api/v1/queues` and `/api/v1/projects/:projectId/queues`
- Job submission under `/api/v1/queues/:queueId/jobs`
- Job details and logs under `/api/v1/jobs/:jobId`
- DLQ listing under `/api/v1/queues/:queueId/dlq`
- Optional AI endpoints under `/api/v1/ai`

Authenticated requests use a bearer JWT. Resource routes enforce organization membership and role checks.

## Build and tests

Run from the repository root:

```powershell
pnpm build
pnpm test
```

GitHub Actions runs dependency installation, build, and automated tests for pushes and pull requests targeting `development` and `main`.

## Deployment and operational notes

- Use a strong, unique `JWT_SECRET` and restrict `CORS_ORIGIN` to trusted frontend origins.
- Use managed PostgreSQL and Redis or persistent production-grade services; do not rely on development credentials.
- Keep `TYPEORM_SYNCHRONIZE=false` in production. This repository does not yet provide a complete versioned migration history, so production schema changes must be planned and applied explicitly before deploying code that requires them.
- Run API and worker as separate processes. Scale workers horizontally according to workload and database capacity.
- Make job handlers idempotent where possible: distributed systems can retry work after process or network failures.
- Configure backups, monitoring, TLS, secret storage, and resource limits in the deployment environment.

## Project layout

```text
apps/
  api/       NestJS HTTP API, auth, tenancy, queues, jobs, telemetry
  worker/    Independent BullMQ worker and task-handler registry
  web/       Next.js operations dashboard
packages/
  shared/    Shared entities, types, and utilities
.github/
  workflows/ci.yml
docker-compose.yml
```

## License

See [LICENSE](LICENSE) for the project license and third-party notices.