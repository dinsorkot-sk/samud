# ADR 0008: Generic Automation Observability and Manual Cron Trigger

Status: Accepted (v0.7, 2026-12-18).

## Context

The engine already provides generic scheduled actions (`ir.cron` backed by `nx_scheduled_job`),
data-driven automation rules (`ir.automation` backed by `nx_automation`), and server actions
(`ir.actions.server` backed by `nx_server_action`). However, two generic operational primitives were
missing for Studio administration and testing:

1. **Runtime observability via ORM**: `nx_scheduled_job` (`next_run`, `last_error`) and
   `nx_automation` (`last_run`, `last_error`) were only readable via raw SQL; `ir.cron` and
   `ir.automation` did not expose runtime status fields through the generic ORM/REST API, and
   `nx_scheduled_job` did not track `last_run`.
2. **Manual scheduled-job execution (`run_now`)**: Administrators had no generic ORM method to
   execute a scheduled job immediately (e.g. from Studio Automation UI or integration tests) without
   mutating `nextcall` and waiting for the background scheduler worker.

## Decision

### 1. Readonly Runtime Observability Fields on `ir.cron` and `ir.automation`

- **`ir.cron`** exposes three non-stored, readonly computed fields (`store: false, readonly: true`)
  joined from the tenant-local `nx_scheduled_job` table:
  - `next_run` (`datetime`): authoritative runtime next execution timestamp.
  - `last_run` (`datetime`): timestamp of the most recent scheduled or manual execution (stored in
    `nx_scheduled_job.last_run`, added idempotently via `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`
    for PostgreSQL and PGlite parity).
  - `last_error` (`text`): truncated error message from the last failed run, cleared to `NULL` when
    the next run starts.
- **`ir.automation`** exposes two non-stored, readonly computed fields (`store: false, readonly: true`)
  joined from the tenant-local `nx_automation` table:
  - `last_run` (`datetime`): last processed watermark timestamp for `on_time` rules.
  - `last_error` (`text`): last recorded error message for `on_time` rules.
- Event-driven triggers (`on_create`, `on_write`, `on_create_or_write`, `on_unlink`,
  `on_change_fields`) intentionally do **not** update `nx_automation.last_run` on every record
  mutation; updating a single config row inside business transactions would introduce hot-row lock
  contention across concurrent writers.
- Pure ORM reads (`compute*`) never execute DDL: if `nx_scheduled_job` or its `last_run` column
  does not exist yet on an uninitialized tenant, the computed fields safely return `null`.

### 2. Generic `ir.cron.run_now` Method and `SchedulerService.runNow`

- `SchedulerService.runNow(key, now?)` and the ORM method `ir.cron.run_now` (callable via
  `POST /api/model/ir.cron/call/run_now`) execute a configured action or built-in
  (`automation.on_time`) job immediately without shifting `next_run`.
- **Security and privilege boundaries**:
  - Calling `runNow` / `ir.cron.run_now` requires `base.group_system` (or superuser) and read access
    to the targeted `ir.cron` record(s).
  - The job always executes in a fresh `Env` bound to the job's configured `user_id` — **never**
    with silent `sudo()`. Model ACLs, record rules, and field groups of `user_id` are enforced in
    full.
  - A non-superuser administrator (`base.group_system`) cannot trigger a job configured with
    `user_id = SUPERUSER_ID`, preventing privilege escalation.
  - Failures roll back the action's transaction, persist `last_error` on `nx_scheduled_job`, and
    return `{ id, key, ok: false, error }` so callers receive structured feedback without losing
    persisted diagnostics.

## Consequences

- **Concept Gate compliance**: All fields and methods are 100% generic engine primitives with zero
  business, pack, or domain logic in `packages/engine`.
- **Multi-tenant & driver parity**: All queries run strictly against the caller's tenant driver and
  use standard PostgreSQL SQL compatible with both PGlite and PostgreSQL.
- **Studio UI**: The advanced automation page (`/studio/automation/advanced`) can inspect job/rule health and trigger
  jobs on demand using only the generic `/api/model/*` endpoints.

## Addendum: rules made in Studio

- Rules a company makes itself have keys starting with `company_`. They count days in the company's time
  zone (default `Asia/Bangkok`); rules of packs keep counting UTC days.
- A date rule never catches up on what came due while the rule, or the job that looks at date rules, was off.
- In a company date rule a record that fails is logged and passed over once. A pack rule still rolls the page back.
- Known limit: daily and weekly routines repeat on a fixed interval, so in a time zone with daylight saving
  they shift by an hour when the clock changes. Thailand has none.
