# ADR 0006: Generic v0.6 automation, field and pack primitives

Status: Accepted (user chose Option A for Issue #47, 2026-12-09). Builds on ADRs 0002, 0004 and 0005.

## Context

The v0.6 Thai packs need to coordinate work across business models without adding pack-specific
behavior to `packages/engine`. They also need bounded access elevation for automation, stable links
after record creation, safe pack prerequisites, and generic concurrency and extension behavior.

## Decision

- **Automation elevation is explicit and model-scoped.** `ir.automation.run_as` is `caller` by
  default, or `system`; `system` requires a non-empty `elevated_models` list of installed models.
  A `caller` rule cannot declare that list. The engine still executes as the triggering user id and
  does not set `su`. For allowlisted models only, the automation may pass model ACL checks, field
  `writeGroups`, `lockAfterCreate`, and transition group gates. Approval requirements on transitions
  remain in force. Record rules, company checks, and other model invariants still apply.
- **Elevation cannot reach shared or security-sensitive data.** Definition and runtime checks refuse
  protected models (including every `ir.*` model, `res.users`, `res.groups`, `res.company`, and mail
  content models), reference data, and shared `res.partner` master data. The allowlist belongs to the
  `Env` for one rule run. Nested caller-run automations clear an inherited allowlist; elevation does
  not flow to another rule. Each elevated run inserts an `automation_elevated` audit row (triggering
  user, rule, action, records and allowlist) inside the same transaction as the action. A run that
  rolls back leaves no audit row, so only committed runs persist an entry. This is scoped elevation,
  never `sudo`.
- **Server actions can be automation-only.** `ir.actions.server.automation_only` (default false) marks
  an action that may run only while an automation rule is on the call stack. A button, API call or
  direct script that starts it is refused with an access error before the action body runs; the same
  action started by an automation rule, or by another action inside that rule's run, is allowed.
  The flag does not grant any access by itself. It only limits who may start the action, and elevation
  stays governed by the rule's `run_as` and `elevated_models`.
- **`lockAfterCreate` protects stored identity fields.** It is valid only for stored, non-computed,
  non-related, non-company-dependent scalar fields (char, text, integer, float, monetary, boolean,
  date, datetime or selection) and many2one links. Create may set the field. Later writes that would
  change its value fail closed; a same-value write is accepted as a no-op. Invalid field definitions
  are rejected. Superuser operations and a system automation that allowlists the model may change the
  value. `writeGroups` remains a separate field-write restriction; only the stated, model-scoped
  automation elevation bypasses it. Request-context defaults do not gain that bypass.
- **Pack prerequisites and fresh-install floors are declared data.** `requires.packs` may name a
  required pack or specify a minimum version. Apply checks prerequisites before applying the pack.
  `freshFrom` refuses an existing tenant whose recorded pack version is older than that floor,
  including an existing unversioned install; a tenant with no prior pack data may install fresh.
  These checks do not migrate old tenant data.
- **Button locking is configurable metadata.** `ir.button.lock_records` locks the target rows inside
  the button transaction before the guard is checked again and the action or method runs. It is a
  generic option for avoiding concurrent state changes and lock-upgrade deadlocks.
- **Module extensions are ownership- and tenant-gated.** Manifest-declared NX-Expr helpers and
  callable methods have one owning module; conflicting registrations are rejected. A helper runs
  only when its owner is installed in the tenant and its required models exist. Catalog validation
  checks extension declarations before registration, so invalid catalogs do not partially register
  extensions.
- **Nested onchange previews accept relational drafts.** The ORM evaluates onchange against nested
  x2many draft records and relational command payloads without persisting those drafts. This remains
  preview behavior; persistence continues through ordinary ORM create/write operations.
- **A custom model can opt in to archiving (issue #52).** `ModelDef.activeField` names a stored, plain
  boolean field the model owns (`nx_model.active_field`, set by the pack step `activeField` or in
  model data). The ORM then treats that field like Odoo's `active`: search, name search, counts,
  grouping and `searchLocked` hide records where it is not true, unless the domain filters on the
  field itself or the context sets `activeTest: false`. Reading by id (`browse().read()`) is never
  filtered, so existing documents keep showing archived links. Models that do not opt in behave as
  before; module models keep using their own `active` column.
  - *Default-true rule.* The flag has no SQL default. A record created without a value stores NULL
    and would be hidden at once, so a pack `activeField` step is refused unless the field is a
    stored boolean with `default: true`. Turning the flag on for a model that already has rows
    sets NULL to TRUE (rows that hold false stay archived); the same backfill runs when a draft that
    switches the flag on is published or a revision is restored.
  - *Switching and clearing.* The pack step refuses a switch from one flag field to a different one, and
    refuses a flag that is readonly or has `writeGroups`. Clearing the flag (`field: null`) makes
    every row visible again, archived ones included, and a new flag starts from its own values, so
    archived state is never carried between fields. A pack cannot change the default of an existing
    field, and the export skips a Studio flag that the step would refuse.
  - *Links to archived records.* For a many2one whose target model opted in, create and write refuse a
    value that is new or changed and points to an archived record ("'X' is archived; choose an active
    record or unarchive it."). Writing back the value a record already holds is accepted, so forms
    that send every field keep working. A superuser, and server scripts (which run with the
    server-only context key `allowArchivedLinks`, not settable through the request context
    whitelist), may link archived records, because scripts copy links from existing documents.
  - *Scripts and archived rows.* A script reads archived rows by passing `activeTest: false` in the
    `search` options of the bridge; a non-boolean value is refused. It does not bypass access rights
    or record rules, and the bridge `claim` still sees active rows only.
  - *Unique keys.* Database unique indexes cover the whole table, so an archived record keeps
    occupying its unique key. A pack that adds a unique field to an archivable model must tell the
    user that the value may belong to an archived record.
- **Portal links support bounded `writableFields` and `actionKey` actions (issues #54, #58).** A Settings
  administrator issuing a single-record portal link (`POST /api/portal/links`) may optionally declare
  `writableFields` (up to 10 field names) and an `actionKey` (`ir.actions.server.key`), enabling an
  unauthenticated recipient to perform one bounded action via `POST /api/portal/act`.
  - *Issue-time validation.* Every field in `writableFields` must be a portable scalar type (`char`,
    `text`, `integer`, `float`, `monetary`, `boolean`, `date`, `datetime`, `selection`) on the target
    model, and must not be `readonly`, group-gated, computed, related, delegated, `create_uid` /
    `write_uid`, or a lifecycle `state_field` declared by `ir.lifecycle`. `actionKey` must exist in
    `ir.actions.server` with `model_name` matching the link's model.
  - *Runtime enforcement and single-use consumption.* `POST /api/portal/act` rejects missing, malformed,
    expired, revoked, or already-used tokens, read-only links (neither `writableFields` nor
    `actionKey`), and missing or inaccessible records with `404` (`Portal link unavailable`). Writes are
    restricted to scalar values on declared `writableFields` (`401` for undeclared fields, `422` for
    non-scalar values). Inside the same database transaction as the write and server action, the token
    is atomically marked consumed (`revoked_at = now()`); if the transaction rolls back (for example on
    a business validation check), the token remains valid for retry, and once committed, any subsequent
    `portal/act` or `portal/read` returns `404`. Internal engine or database errors are never leaked to
    the portal caller.
- **Conditional field locks (`ir.field.lock`, `packages/engine/src/policy/fieldlock.ts`).** A
  system-only (`base.group_system`) metadata model `ir.field.lock` locks writes to a plain stored
  scalar (`char`, `text`, `integer`, `float`, `monetary`, `boolean`, `date`, `datetime`, `selection`)
  or `many2one` field on `model` whenever at least one record in `related_model` links to the target
  row via a stored `many2one` `related_field` and matches an optional JSON `domain` (empty matches any
  linked record).
  - *Validation and fail-closed indexing.* `compileFieldLock` / `checkFieldLockRecords` require a
    concrete non-protected target model, a plain stored (non-magic, non-computed, non-related,
    non-delegated, non-company-dependent) target field, a concrete `related_model` with a stored
    `many2one` `related_field` pointing to `model`, a compilable `domain`, up to 50 existing group
    codes in `bypass_groups`, and an optional `message` (up to 500 chars). Any active row that fails
    index compilation fails closed on writes, creates, and unlinks of `model` until repaired or
    removed.
  - *Runtime enforcement.* On `write`, `checkFieldLocks` (invoked by `policyGuards`) locks target rows
    with `FOR NO KEY UPDATE`, allows no-op writes whose normalized value matches the stored value, and
    raises `FieldLockError` (`ValidationError`) if a matching `related_model` row exists. Superuser
    (`env.su`) and callers belonging to any group in `bypass_groups` are exempt.
- **Button group authorization and fail-closed group-delete guard (`ir.button.group_ids`,
  `packages/engine/src/services/actions.ts`, `packages/engine/src/security/group-refs.ts`).**
  `ir.button.group_ids` (synced to `nx_button.groups` as sorted deduplicated group codes via
  `ButtonService.define` / `checkButtonRecords`) restricts execution of registered `action` or
  `object` buttons. An empty/omitted group list leaves the button unrestricted (requiring only record
  read access and any Studio view group clauses).
  - *Runtime enforcement.* `ButtonService.checkButtonGroups` checks non-superuser callers during
    `execute`, `checkViewAccess`, and `checkReplayAccess`; callers must belong to at least one group
    in `nx_button.groups` (evaluated against their transitive group closure) or receive `AccessError`.
  - *Group-delete guard.* Because deleting a `res.groups` row cascades `ON DELETE CASCADE` relation
    rows and an empty `group_ids` set means unrestricted, `assertGroupsUnreferenced` locks the target
    `res_groups` rows `FOR UPDATE` (preventing concurrent relation-insert races) and refuses deletion
    with `ValidationError` while any `ir.button.group_ids` link still references the group.
- **Field-scoped record rules (`ir.rule.field_names`, `packages/engine/src/security/records.ts`,
  `packages/engine/src/security/access.ts`).** `ir.rule.field_names` (optional JSON list of 1–50
  non-magic writable field names on the target model, synced to `nx_rule.fields`) narrows a record
  rule so it triggers on `write` and/or `create` only when at least one listed field is being written.
  - *Validation.* `ruleFieldNames` / `checkRuleRecords` verify every named field exists on the model
    (including company-dependent fields), reject magic fields (`id`, `create_date`, `write_date`,
    `create_uid`, `write_uid`, `parent_path`), and require `perm_read` and `perm_unlink` to be false
    (read and unlink have no written field set). An unparsable stored list falls back to record-wide
    (`null`, fail closed).
  - *Composition.* In `ruleDomainFor`, a field-scoped rule is skipped only when `written` field names
    are provided for `write` or `create` and none of its fields are present (callers that omit
    `written` fail closed). Applicable field-scoped rules form their own block — `(scoped globals
    ANDed) AND (scoped group rules ORed)` — ANDed on top of the record-wide rule block, so a
    field-scoped rule can only restrict further and never widens access.
- **Engine stays business-neutral.** These are generic mechanisms. Pack-specific workflows and
  business rules remain in pack data and bounded scripts as described by ADR 0005; no Thai or other
  business workflow is added to `packages/engine`.

## Consequences

- Pack authors must keep elevation allowlists as small as the action requires and use audit rows to
  trace committed elevated work; failed, rolled-back runs leave no audit row. Actions that must never
  be called directly (for example internal posting steps) should set `automation_only`.
- A field protected by `lockAfterCreate` must receive its final link or scalar value at creation,
  unless a deliberately elevated automation on that model performs a later correction.
- A pack author must raise `freshFrom` when a re-apply would otherwise preserve incompatible old
  metadata; operators must create a fresh tenant or perform a separately approved migration for
  tenants below that floor.
- A pack that opts a model in to archiving must give the flag field `default: true` and must patch
  every script that reads that model by id to pass `activeTest: false`; otherwise archived records
  look missing to the script.
- Portal links that grant `writableFields` or `actionKey` are single-use for `portal/act`; workflows
  that require multiple portal round-trips must issue a new link per step, and server actions exposed
  via `actionKey` should enforce their own preconditions (such as requiring a signature or checking
  record state).
- The PGlite automation-elevation suite is also included in the real PostgreSQL parity set.
- Packs or administrators removing a group used by `ir.button.group_ids` must first detach it from the
  restricted buttons; `res.groups` unlink fails closed while any button still references the group.
- Field-scoped `ir.rule` rows (`field_names`) are strictly additive restrictions for `write`/`create`
  and must never be used to grant access or replace record-wide company/read isolation rules.

