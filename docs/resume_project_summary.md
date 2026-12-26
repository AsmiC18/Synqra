# Project summary for portfolio and resume use

## Project title

**Distributed Job Scheduler with LLM-Assisted Operations**

## Short description

A TypeScript-based distributed background job scheduling platform with a NestJS API, BullMQ/Redis queueing, PostgreSQL/MySQL persistence, independently running workers, a Next.js dashboard and an optional OpenAI-compatible LLM integration for job failure diagnosis and operational assistance.

## Resume bullets (use only after running and validating the project)

- Built a distributed background job scheduling platform using NestJS, TypeScript, BullMQ, Redis and PostgreSQL/MySQL, with independently scalable worker processes and configurable queue concurrency.
- Implemented job lifecycle management including delayed and scheduled execution, priority handling, idempotency, retry/backoff policies, execution history and dead-letter queue recovery.
- Developed an allow-listed worker task-handler registry with payload validation, execution timeouts, cooperative abort signalling and persisted structured results.
- Implemented JWT-based authentication, bcrypt password hashing, organization membership and role-based authorization with organization-scoped project, queue and job access checks.
- Integrated an OpenAI-compatible LLM provider for evidence-grounded job failure analysis and an organization-scoped operations assistant, with server-side secrets, prompt-injection-aware context handling and no autonomous production actions.
- Built a Next.js operations dashboard with live job/worker views, execution logs and telemetry derived from persisted execution records.

## Add measured results before submitting a resume

Do not invent throughput or reliability numbers. Run repeatable tests and record:

- Jobs submitted per second and completed per second.
- Median and p95 job execution latency.
- Retry success rate for controlled transient failures.
- Duplicate execution rate under concurrent workers.
- Worker recovery time after terminating a worker process.
- AI diagnostic latency, token usage and provider cost for a fixed test set.

Include the test environment (CPU, memory, database, Redis version, worker count and concurrency) alongside every benchmark. A benchmark without its environment is difficult to interpret.

## Important implementation boundaries

- The included task handlers are working examples. Application-specific work such as sending email or processing images requires adding and testing a handler for the relevant external service.
- The AI integration provides real LLM calls when configured, but it does not autonomously modify production jobs or queues.
- The repository does not yet contain a complete database migration history. Create and review migrations before production use; do not enable TypeORM synchronization on production data.
- A worker timeout signals abort to a handler, but a handler must cooperate with the supplied `AbortSignal` to stop external work safely.
- Complete integration, load and security tests against real PostgreSQL and Redis infrastructure are still required before making production-readiness claims.
