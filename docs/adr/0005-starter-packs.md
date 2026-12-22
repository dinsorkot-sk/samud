# ADR 0005: Starter packs: declarative, idempotent tenant setup over no-code surfaces

Status: Accepted (user chose the "Thai starter pack" phase, 2026-11-27). Builds on ADR 0004.

## Context

The Sales → ledger proofs (T3a/T3b) configure a tenant through roughly 200 HTTP calls kept in test
code. A real tenant needs the same configuration without copying test code. That configuration
belongs in versioned pack data and uses the generic no-code surfaces ADR 0004 defines; bounded
server-action scripts are allowed as executable pack data under the limits below.

## Decision

- **Format.** A starter pack is a versioned JSON file shipped with the API (`apps/api/packs/`). It holds
  ordered steps of these kinds:
  - `model`: a Studio model;
  - `field`: a Studio field;
  - `expressions`: a custom model's NX-Expr onchange and constraint hooks (this amendment);
  - `record`: a record upserted by external id;
  - `update`: a write to an existing record.

  Values may use `$ref`, `$param`, `$search` and `$jsonText`. A pack may also define
  `ir.actions.server` and `ir.automation` records whose bounded, sandboxed action code is JavaScript
  executed in QuickJS or whose expressions use NX-Expr. Scripts are pack content, not engine code:
  they run only through generic engine primitives such as server actions and automations, while
  expressions run through the NX-Expr evaluator. Server actions enforce source, time, row and nesting
  limits (defaults: 50,000 characters, 5 seconds, 1,000 rows and depth 5). The engine contains no
  pack-specific business logic. Pack uploads remain out of scope; shipped pack content is versioned
  with the API release. The format is documented in
  `apps/api/packs/README.md`.
- **Surface.** Two endpoints, for Settings administrators only:
  - `GET /api/packs` lists the packs;
  - `POST /api/packs/:name/apply` applies one, with parameters such as `company`.
- **Same rules as manual setup.**
  - Models and fields use the operations behind `POST /api/studio/model` and `POST /api/studio/field`,
    now shared in `apps/api/src/engine/studio-ops.ts` with every check: protected models, the
    `res.company` field restrictions, one2many inverses and option rules.
  - Records go through the ORM with the caller's own rights in the target company, which must be one
    of the caller's allowed companies. ACLs, record rules, constraints and `ir.lifecycle` /
    `ir.date.lock` guards apply. Nothing runs as superuser.
- **Idempotent, not atomic.**
  - Existing models and fields are kept. A field that exists with another type is an error.
  - Records are bound to external ids `pack_<name>.<id>` (per company: `pack_<name>_c<company>.<id>`)
    through the new engine `ExternalIdService`, which is Settings-only and runs in the caller's
    transaction. On re-apply they are rewritten unless marked `noupdate`.
  - Applies of the same pack are serialized while they run in one API process. Each step commits
    independently, so a later failure does not rollback earlier steps.
  - Concurrent applies for the same pack and company are serialized in the API process. Pack files
    may declare an optional company-currency prerequisite under `requires.currency`.
  - Each step commits on its own, because schema changes rebuild the registry. After a failure, the
    administrator fixes the cause and applies again.
- **Proof.** `apps/api/test/th-pack.suite.ts` applies `th_accounting` to an empty tenant, re-applies it,
  and runs the Thai journeys. It runs on PGlite and on real PostgreSQL.
- **Update (2026-12, generic engine).** The earlier Thai packs (`th_accounting`, `th_purchasing`,
  `th_inventory`) and their suites were removed together with the business modules (`uom`, `product`,
  `account_core`, `sales_core`) they depended on. The pack mechanism stayed and was proven on
  business-neutral inline packs (`apps/api/test/fixtures/role-pack.ts` in `pack-menus` and
  `ui-buttons`, plus `pack-views` and `pack-resume`).
- **Update (2026-12, data-only Thai packs).** Official Thai starter packs were subsequently rebuilt as
  pure data-only packs (`th-accounting`, `th-product`, `th-inventory`, `th-sales`, `th-purchasing`,
  `th-crm`) shipped in `apps/api/packs/` with no business modules in `@samud/engine`. See
  `apps/api/packs/README.md` for dependency order and pack structure.

## Amendment (2026-12-07): model expressions in packs

Packs may also include an `expressions` step for a custom model that the same pack declares with a
`model` step. It uses the same NX-Expr `onchange` and `constraints` definitions as Studio and
validates that referenced fields exist. It merges by key: the pack owns only the onchange fields and
constraint names it lists, so re-applying restores those entries and keeps hooks added in Studio or
by another pack. This is idempotent, does not add an uninstall path, and is documented in
`apps/api/packs/README.md`.

## Amendment (2026-12-10): batched schema runs (#57)

The "each step commits on its own" rule above stays true for data steps and for the failure path, but
schema steps are now applied in runs, because migrating and rebuilding the registry after every
single step made applying the large official packs slow.

- **Batching.** A run is a maximal contiguous sequence of more than one `model`, `field`, `recName`
  or `expressions` step. `PacksService` applies each run in one `MetadataStore.batch()`: one schema
  lock, one transaction, one migration plan and apply, one `nx_metadata_revision` (summary
  `Pack <name> steps a-b`) and one registry swap after the commit. `record`, `menu`, `view` and
  `update` steps, and a schema step that stands alone, run as before. Applying the official Thai
  packs writes 8 revisions in total, and a re-apply that changes nothing writes none.
- **Staged checks.** Inside a run, idempotency, field targets, one2many inverses, `recName` and the
  merge of several `expressions` steps read the batch's staged models, so a step can use a model or
  field that an earlier step of the same run created. Side rows that `createStudioModel` writes
  (actions and menus) commit or roll back with the batch.
- **Engine primitive.** `MetadataStore.batch()` is generic and knows no pack. It accepts only
  additive operations; destructive operations and `addMixin` are not available inside a batch. The
  registry is swapped inside the schema-lock callback right after the commit, so a lock failure after
  the commit cannot leave a stale registry.
- **Failure.** The batch is atomic. If it fails for any reason other than a lost pack lock or a
  schema-lock `ConcurrencyError`, the API reloads the registry and replays the run step by step
  through the per-call path. Earlier steps commit one by one, the failing step reports its exact
  index, and `completed steps 1-k` stays accurate, so resume behaves as before.
- **Lock loss.** If the pack lock is lost, or the schema lock times out with a `ConcurrencyError`,
  the run is neither replayed nor committed. The apply fails at the run's first step, and the
  administrator applies again.
- **Trade-offs.** One revision per batch makes metadata rollback of a pack apply coarser (per batch,
  not per step). The schema lock is held for the whole batch, so a Studio change on the same tenant
  may wait or get a "try again" error while a pack applies.

## Consequences

- A pack upgrade never removes or retypes fields or deletes records. Destructive changes stay manual
  Studio operations.
- No pack has been uninstalled yet; uninstall is not provided.
- Pack-created records are ordinary data: administrators can change them, and a re-apply restores
  everything not marked `noupdate`.
- Pack scripts are executable configuration and therefore remain inside the shipped-pack trust
  boundary. The QuickJS sandbox and its execution limits apply; packs do not gain direct engine-code
  or filesystem access.
- Packs ship with the API release. Uploading third-party packs is out of scope: it would make pack
  content a trust boundary.
