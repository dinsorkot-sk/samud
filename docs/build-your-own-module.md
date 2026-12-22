# Build Your Own Module in SAMUD ERP

SAMUD ERP is a metadata-driven, multi-tenant ERP platform. Instead of hardcoding business logic into the core engine, SAMUD separates **generic engine primitives** (`packages/engine`) from **business modules and packs**.

Depending on what you are building, there are three ways to extend SAMUD:

| Approach | Best For | Where It Lives | Requires Code Deploy? |
|---|---|---|---|
| **1. No-Code Studio** | Tenant-specific custom models (`x_*`), fields, views, menus, and AI-assisted prototyping | Tenant database (`/studio/models`, `/studio/views`, `/studio/copilot`) | No |
| **2. Data-Only Starter Pack** | Reusable, versioned business processes (schemas, roles, rules, lifecycles, automations, views, menus) | `apps/api/packs/<name>.json` | Ships with API release |
| **3. TypeScript Engine Module** | Core/platform capabilities, custom ORM hooks, `expressionHelpers`, and `callableMethods` | `packages/engine/src/<module>/manifest.ts` | Yes (compiled & registered in `ModuleCatalog`) |

> **Concept Boundary (`pnpm check:concept`):** `packages/engine` must remain business-neutral. Domain-specific models, tax rules, and business workflows belong in data-only starter packs (`apps/api/packs/`) or Studio metadata, never in `packages/engine/src/`.

---

## 1. No-Code Studio Modules

Every Settings administrator (`base.group_system`) can build a working module directly in the UI without writing JSON or TypeScript:

1. **Create a Custom Model (`/studio/models`):**
   - Model names must start with `x_` (e.g. `x_repair_ticket`, matching `/^x_[a-z0-9_]+$/`, max 63 chars).
   - Add typed fields (`char`, `text`, `integer`, `float`, `monetary`, `boolean`, `date`, `datetime`, `selection`, `json`, `many2one`, `one2many`, `many2many`, `reference`).
   - Configure `computeExpr`, `defaultExpr`, `onchange`, and `constraints` using **NX-Expr** (sandboxed JavaScript expressions evaluated via QuickJS).
   - Draft changes and publish them atomically, or restore previous metadata revisions.
2. **Expose a Menu & Window Action (`POST /api/studio/menu`):**
   - Studio models start with Settings-only access (`base.group_system`).
   - Creating a menu (`studio.menu_app_<model>`) and window action (`studio.action_app_<model>`) makes the model appear in `/app` for users who have read access.
3. **Customize Views & Buttons (`/studio/views`):**
   - Arrange `list`, `form`, `kanban`, `search`, `calendar`, `pivot`, `graph`, `gantt`, or `map` views.
   - Add header buttons wired to `ir.actions.server` or `ir.transition`.
4. **Grant Access Rights:**
   - Add `ir.model.access` (and optionally `ir.rule`) records in `/admin/roles` so non-admin users can read/write the new `x_*` model.
5. **AI Studio Copilot (`/studio/copilot`):**
   - Describe your app in natural language; Copilot drafts the models, fields, views, and menus for review before publishing.

---

## 2. Data-Only Starter Packs (`apps/api/packs/`)

A starter pack is a versioned JSON file in `apps/api/packs/` named `<pack-name>.json` (using hyphens `-` in the filename for underscores `_` in the pack `name`, e.g. `my-sales.json` for `my_sales`).

### 2.1 Pack Manifest & Versioning

```jsonc
{
  "name": "my_sales",
  "version": "1.0.0",
  "freshFrom": "1.0.0",
  "title": "My Sales",
  "description": "Custom sales orders, lines, and approval workflow",
  "modules": ["base"],
  "requires": {
    "currency": "THB",
    "packs": [
      "my_base",
      { "name": "my_product", "minVersion": "1.2.0" }
    ]
  },
  "params": {
    "company": { "model": "res.company", "label": "Target Company" }
  },
  "steps": [
    // ordered schema, record, menu, view, and update steps (max 2000)
  ]
}
```

Key top-level fields enforced by `PacksService` (`apps/api/src/engine/packs.service.ts`):

- **`name`**: `/^[a-z][a-z0-9_]{0,40}$/` (cannot end with `_c<number>`, which is reserved for per-company external IDs).
- **`version`**: Numeric dotted version (`x`, `x.y`, `x.y.z`, or `x.y.z.w`). Recorded tenant-wide in `ir.config_parameter` as `pack.<name>.version`. Downgrades are refused.
- **`freshFrom`** *(optional)*: Minimum previously installed version allowed to upgrade in place. If a tenant already has pack data at an older version (or unversioned legacy data), applying is refused with a bilingual TH/EN error instructing the operator to create a new tenant. Fresh tenants with no prior data for this pack are allowed.
- **`modules`**: Engine modules that must be installed in the tenant (e.g. `["base"]`).
- **`requires`** *(optional)*:
  - `currency`: Required company currency code (e.g. `"THB"` or `"USD"`).
  - `packs`: Prerequisite packs (`"pack_name"` or `{ "name": "pack_name", "minVersion": "1.0.0" }`). Checked tenant-wide before any step runs.
- **`params`**: Runtime parameters prompted on apply (e.g. `{ "company": { "model": "res.company", "label": "..." } }`).

### 2.2 Applying & Idempotency

Settings administrators apply packs via API or `/admin/company` / `/studio/marketplace`:

```http
GET  /api/packs
POST /api/packs/my_sales/apply
Content-Type: application/json

{ "params": { "company": 1 } }
```

- Runs with the **caller's own rights** (never `sudo`).
- Concurrent applies of the same pack are serialized in the API process.
- **Idempotent**: existing models and fields are kept (changing an existing field's `type` is an error). Records are upserted by external ID (`pack_<name>.<id>`, or `pack_<name>_c<company>.<id>` when `perCompany: true`). Set `"noupdate": true` on a `record` step to preserve administrator edits on re-apply.
- **Batched Schema Runs**: Contiguous sequences of schema steps (`model`, `field`, `recName`, `activeField`, `fieldGroups`, `expressions`) are applied in a single `MetadataStore.batch()` transaction and one registry swap. If a batch fails, `PacksService` falls back to step-by-step replay so earlier valid steps commit and the exact failing step index is reported.

### 2.3 Special Values in `values` and `target`

| Expression | Meaning |
|---|---|
| `{ "$ref": "group_seller" }` | Resolves external ID `pack_<name>.group_seller` (checks per-company ID first, then global). |
| `{ "$ref": "base.group_system" }` | Resolves any full external ID (`<module>.<id>`). |
| `{ "$param": "company" }` | Substitutes the numeric parameter passed to `POST /api/packs/:name/apply`. |
| `{ "$search": { "model": "res.groups", "domain": [["code", "=", "base.group_user"]] } }` | Finds the single matching record ID (includes archived records; 0 or >1 matches fail). |
| `{ "$jsonText": { "x_order_id": "record.id" } }` | Serializes the resolved value as a JSON string (useful for `values_json` or `domain_force`). |
| `{ "$concat": ["prefix-", { "$param": "company" }] }` | Concatenates resolved strings or finite numbers. |

### 2.4 Schema Steps

Place schema steps in contiguous runs for fast batched migration:

- **`model`**: `{ "model": { "name": "x_order", "description": "Orders" } }` — creates a Studio custom model (`x_*`) with default Settings-only access and a default menu/action.
- **`field`**: `{ "field": { "model": "x_order", "name": "x_amount", "type": "float", "default": 0 } }` — supports all Studio field options (`required`, `readonly`, `index`, `unique`, `groups`, `writeGroups`, `lockAfterCreate`, `computeExpr`, `defaultExpr`, `depends`, `comodel`, `inverseName`, `ondelete`, `selection`, etc.).
  - **`lockAfterCreate: true`**: Valid on stored, non-computed, non-related, non-company-dependent scalar fields and `many2one` links. Can be set on `create`, after which writes that change the value fail closed (same-value writes are no-ops; only `su` or a `run_as: 'system'` automation allowlisting the model can modify it). Note: the option key is camelCase `lockAfterCreate`.
- **`recName`**: `{ "recName": { "model": "x_order", "field": "x_name" } }` — sets the display name field (`null` clears it).
- **`activeField`**: `{ "activeField": { "model": "x_order", "field": "x_active" } }` — opts a custom model into record archiving (`null` clears it).
  - Must come **after** the `field` step that creates it.
  - The field must be a stored `boolean` with `default: true`, and must **not** have `readonly: true` or `writeGroups`.
  - When enabled on a model with existing rows, `NULL` values are backfilled to `true`.
  - Server scripts that look up records by ID on an archivable model should pass `{ activeTest: false }` to `search(...)` so archived records remain readable in historical documents.
- **`fieldGroups`**: `{ "fieldGroups": { "model": "x_order", "field": "x_cost", "groups": ["my_sales.manager"] } }` — restricts an existing custom field's visibility/access to specific groups (`null` clears). If the field is `required`, it must have a `default` or `defaultExpr`.
- **`expressions`**:
  ```json
  {
    "expressions": {
      "model": "x_order",
      "onchange": {
        "x_partner_id": "[['x_name', x_partner_id.name]]"
      },
      "constraints": [
        {
          "name": "x_amount_positive",
          "expression": "x_amount >= 0",
          "fields": ["x_amount"],
          "message": "Amount must be non-negative"
        }
      ]
    }
  }
  ```
  Merges by key (`onchange` field name and `constraint.name`), preserving hooks added in Studio or by other packs.

### 2.5 Data, Security, Menus, and Views

- **`record`**: Upserts an ORM record by external ID. Common models configured in packs:
  - `res.groups` (role groups with `code` and `implied_ids`)
  - `ir.model.access` (model-level `perm_read`, `perm_write`, `perm_create`, `perm_unlink` per `group_id`)
  - `ir.rule` (record-level domain filters per `group_ids`, or empty `group_ids` for global rules)
- **`update`**: Writes `values` to an existing record identified by `target` (e.g. `{ "$param": "company" }`).
- **`menu`**: Creates `nx_menu` (`pack_<name>.menu_<id>`) and, when `model` is provided, a window action (`pack_<name>.action_<id>`). Supports `parent`, `sequence`, `groups`, `viewTypes`, `domain`, and `context` (`defaults`, `lang`, or `nx_*` keys).
- **`view`**: Creates `nx_view` (`pack_<name>.view_<id>`) with either:
  - `arch`: `{ "tag": "list", "attrs": {}, "children": [...] }` (max 600 nodes, depth 16), or
  - `inherit`: `{ "from": "<module>.view_<id>", "patches": [{ "target": "...", "position": "after", "node": { ... } }] }`.
  - Validated at apply time against the model's fields, groups, and domain syntax.

### 2.6 Lifecycle, Buttons, and Server Automations

Packs can build full state-machine workflows without engine code:

1. **Lifecycle Policy (`ir.lifecycle`):**
   Declares `model`, `state_field`, `initial_state`, and `locks` (fields locked in specific states).
2. **Transitions (`ir.transition`):**
   Declares `model`, `key`, `from` (array of states), `to` (target state), `groups` (allowed role codes), and `checks` (`[{ "expr": "...", "message": "..." }]`).
3. **Server Actions (`ir.actions.server`):**
   Supports `transition`, `create_record`, `write_record`, `multi`, `call_method`, and sandboxed QuickJS scripts (subject to source 50,000 chars, 5s timeout, 1,000 rows, and nesting depth 5).
   - Set `"automation_only": true` on internal actions that should only run when an automation rule is on the call stack (direct button/API calls are refused).
4. **Buttons (`ir.button`):**
   Binds an `action` to a `model_name` with a `guard` NX-Expr. Set `"lock_records": true` to lock target rows in the transaction before re-checking the guard and running the action.
5. **Automations (`ir.automation`) & Scoped Elevation (`run_as`):**
   - `run_as` defaults to `"caller"`.
   - Set `"run_as": "system"` with a non-empty `"elevated_models": ["x_order", "x_bill"]` list when an automation must bypass model ACLs, `writeGroups`, `lockAfterCreate`, or transition group gates on those specific models.
   - **Never `sudo`**: the engine still runs as the triggering user ID, enforces record rules and company checks, refuses protected models (`ir.*`, `res.users`, `res.groups`, `res.company`, `mail.*`, `res.partner`), does not propagate elevation to nested `caller` rules, and writes an `automation_elevated` audit row on commit.

### 2.7 External Customer Portal (`/portal`)

Any model (including `x_*` pack models) can be shared externally via scoped, read/act-limited portal tokens (`apps/api/src/engine/portal.controller.ts`):

- **Issue a token (`POST /api/portal/links`):** Authenticated user specifies `model`, `recordId`, `fields` (1–25 readable scalar fields), optional `writableFields` (up to 10), optional `actionKey`, `includeChatter`, and `expiresInDays` (1–30, default 7). Returns `{ id, token: "nxp1.<tenant>.<secret>", expiresAt }`.
- **External access:** Recipients open `/portal` with `Authorization: Bearer nxp1.<tenant>.<secret>` to call `POST /api/portal/read` or `POST /api/portal/act`.
- **Revoke (`POST /api/portal/links/revoke`):** Revokes a token by `id`. Private models (`res.users`, `res.groups`, `res.company`) cannot be exposed.

---

## 3. TypeScript Engine Modules (`ModuleManifest`)

Use a TypeScript module in `packages/engine/src/<module>/manifest.ts` only for **generic, business-neutral** platform capabilities.

### 3.1 `ModuleManifest` Contract

Defined in `packages/engine/src/contracts/index.ts`:

```ts
export interface ModuleManifest {
  name: string;        // /^[a-z][a-z0-9_]*$/
  version: string;     // x.y.z
  summary?: string;
  depends: string[];   // e.g. ['base']
  models?: ModelDef[];
  access?: AccessRule[];
  rules?: RecordRule[];
  views?: ViewDef[];
  actions?: ActionDef[];
  menus?: MenuDef[];
  data?: DataRecord[];
  expressionHelpers?: Record<string, ModuleExpressionHelper>;
  callableMethods?: ModuleCallableMethod[];
  hooks?: {
    preInit?: (env: Env) => Promise<void>;
    postInit?: (env: Env) => Promise<void>;
    migrate?: Record<string, (env: Env) => Promise<void>>;
    uninstall?: (env: Env) => Promise<void>;
  };
}
```

### 3.2 `ModuleCatalog` Validation & Dependency Rules

`ModuleCatalog` (`packages/engine/src/modules/catalog.ts`) validates all manifests at startup in topological dependency order:

- A module may only extend (`extends`), delegate (`delegates`), or link (`comodel`) to models defined by itself or its **transitive dependencies**. Cross-module references without declaring the dependency are rejected.
- All `expressionHelpers` and `callableMethods` are validated process-wide before any are registered, so an invalid catalog registers nothing.

### 3.3 `expressionHelpers`

Modules can contribute custom NX-Expr functions via `expressionHelpers`:

```ts
expressionHelpers: {
  my_helper: {
    pure: true,
    sync: (x) => Number(x) * 2,
    requires: ['x_my_model'], // optional if the module defines its own models
  },
  my_async_lookup: {
    resolve: async (env, [id]) => {
      // Runs with the caller's env; must respect caller's access rights
      const rows = await env.model('my.model').browse([Number(id)]).read(['name']);
      return rows[0]?.name ?? '';
    },
    sideEffects: false,
  },
}
```

Rules enforced by `packages/engine/src/modules/extensions.ts` and `ModuleCatalog`:
- Provide **exactly one** of `sync` or `resolve`.
- `pure: true` is allowed only on `sync` helpers (required for stored computed fields).
- `sideEffects: true` is allowed only on `resolve` (async, impure) helpers; side-effecting helpers are blocked in read-only evaluations.
- **Installed-module gate**: Helpers are reserved process-wide, but at runtime they execute **only** in tenants where the owning module is installed and all `requires` models exist (defaults to the models the module defines; `requires` is mandatory if the module defines no models).
- **Limitation**: Module helpers are available in ORM-evaluated expressions (computes, defaults, constraints, onchange, server actions, button guards). Synchronous template rendering (mail templates, report bodies) does not offer them—expose the value as a computed field on the model and render that field instead.

### 3.4 `callableMethods`

Modules can expose specific model methods to `call_method` server actions:

```ts
callableMethods: [
  { model: 'my.model', method: 'recomputeTotals' },
]
```

- Claiming a `model.method` already owned by another module is rejected.
- At define and run time, `call_method` fails closed unless the owning module is installed in the tenant and the target model exists.

---

## 4. Testing & Verification

Before committing a new pack or engine module:

1. **Concept Guard (required for any `packages/engine` change):**
   ```sh
   pnpm check:concept
   ```
   Ensures `packages/engine/src/` contains no business model names, Thai/tax-specific terms, or pack-specific identifiers.
2. **Pack & Engine Tests:**
   - Test pack apply, re-apply (idempotency), `freshFrom`, `requires.packs`, access rights, record rules, and transitions on PGlite (and PostgreSQL where applicable).
   - Test `pnpm lint`, `pnpm typecheck`, `pnpm test`, and `pnpm build`.
