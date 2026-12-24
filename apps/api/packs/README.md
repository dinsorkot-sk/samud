# Starter packs

A starter pack is a JSON file that sets up a tenant for a business process using only no-code
surfaces: Studio models and fields, model expressions, and ordinary records (access rights, record rules, `ir.*`
policies, sequences, server actions, buttons, master data), plus menus and views. Decision:
[ADR 0005](../../../docs/adr/0005-starter-packs.md).

**Official Thai packs** (17 total) are shipped in this directory and must be applied in dependency order:
1. `th_accounting` (`apps/api/packs/th-accounting.json`), `th_product` (`apps/api/packs/th-product.json`), `th_hr` (`apps/api/packs/th-hr.json`, v1.0.0), `th_helpdesk` (`apps/api/packs/th-helpdesk.json`, v1.0.0), and `th_marketing` (`apps/api/packs/th-marketing.json`, v1.0.0)
2. `th_inventory` (`apps/api/packs/th-inventory.json`, requires `th_product`, `th_accounting`), `th_payroll` (`apps/api/packs/th-payroll.json`, v1.0.0, requires `th_accounting`, `th_hr`), and `th_project` (`apps/api/packs/th-project.json`, v1.0.0, requires `th_accounting`)
3. `th_sales` (`apps/api/packs/th-sales.json`, requires `th_product`, `th_accounting`, `th_inventory`), `th_purchasing` (`apps/api/packs/th-purchasing.json`, requires `th_product`, `th_accounting`, `th_inventory`), `th_pos` (`apps/api/packs/th-pos.json`, v1.0.0, requires `th_accounting`, `th_product`, `th_inventory`), and `th_mrp` (`apps/api/packs/th-mrp.json`, v1.0.0, requires `th_accounting`, `th_product`, `th_inventory`)
4. `th_crm` (`apps/api/packs/th-crm.json`, requires `th_sales`) `th_ecommerce` (`apps/api/packs/th-ecommerce.json`, v1.0.0, requires `th_accounting`, `th_product`, `th_sales`), and `th_wholesale_delivery` (`apps/api/packs/th-wholesale-delivery.json`, v1.0.0, requires `th_accounting`, `th_product`, `th_inventory`, `th_sales`)
5. `th_field_tracking` (`apps/api/packs/th-field-tracking.json`, v1.1.0; optional add-on with no required pack. It links to `th_wholesale_delivery` prep orders and `th_sales` deliveries when they are installed. Drivers also need the driver role of that pack, otherwise a finished job leaves its document to be updated by hand)
6. `th_wholesale_delivery_demo` (`apps/api/packs/th-wholesale-delivery-demo.json`, v1.0.0, requires `th_wholesale_delivery`; demo data only, do not install on production)

Summary order:
- Commerce, POS, eCommerce, Manufacturing & Accounting: `th_accounting` > `th_product` > `th_inventory` > `th_sales` / `th_purchasing` / `th_pos` / `th_mrp` > `th_crm` / `th_ecommerce` / `th_wholesale_delivery` (from `th_sales`) > `th_wholesale_delivery_demo`
- HR & Payroll: `th_accounting` + `th_hr` > `th_payroll`
- Projects & Timesheets: `th_accounting` > `th_project`
- Helpdesk & Email Marketing: `th_helpdesk`, `th_marketing` (standalone)
Put your own pack files in this directory as `<name with - for _>.json` (for example `my-sales.json` for the pack `my_sales`); `GET /api/packs` lists them.

## Apply

A Settings administrator calls:

```http
GET  /api/packs                          # list packs and their parameters
POST /api/packs/<name>/apply             # body: { "params": { "company": <res.company id> } } when the pack declares it
```

A `company` parameter must be one of the administrator's allowed companies. The pack runs with the
administrator's own rights, so access rights, record rules, constraints and policy guards all apply.

The response counts what changed, for example
`{ "created": { "models": 12, "fields": 100, "records": 80, "menus": 4, "views": 3 }, "updated": 2, "unchanged": 0 }`.

Applying again is safe:
- existing models and fields are kept;
- records are found again by their external id and rewritten, except records marked `noupdate`,
  which keep administrator edits.

Each step commits on its own. If a step fails, fix the cause and apply again.

## Versions

The applied version is recorded in `ir.config_parameter` as `pack.<name>.version`. Because pack
schemas, groups, and menus are tenant-wide, `pack.<name>.version` and `requires.packs` checks are
also tenant-wide. Applying a newer version upgrades in place; applying an older version than the
recorded one is refused (no downgrade). A pack may declare `freshFrom`: a tenant that applied a
version older than that (or applied the pack before versions were recorded) is refused with
"create a new tenant", because re-applying would keep its old access rights. Note: `freshFrom`
guards `th_sales` (and `th_inventory` / `th_purchasing`), not `th_product`; applying `th_product` on
an old 1.1/1.2 dev tenant duplicates the UoM/tax seeds, so **recreate dev tenants** when upgrading.

Ledger posting (#168, th_accounting 1.13.0, th_sales 1.14.0): posting a sale invoice creates and posts its
`out_invoice` tax invoice entry (AR 1120 / revenue 4100 / output VAT 2150, journal SAL) and links it as
`x_sale_invoice.x_move_id`; posting a payment creates and posts its bank entry (bank / receivable or payable, WHT
1150 or 2160) in `x_payment.x_entry_id`. Both run as system automations and post through `th_accounting.move_post`
(`x_move.x_auto_post`). Upgrading is in place, but documents posted before the upgrade are **not** back-filled
(an accountant may have booked them by hand); a Settings administrator can link an existing entry to a posted
sale invoice. Only company-currency invoices and payments are posted automatically; others are refused with a
message to book them in Accounting.

Tenants created with the removed pre-generic-engine business modules (`uom`, `product`, `account_core`,
`sales_core`) are **unsupported** for migration to starter packs: their models are not loaded at
startup and `POST /api/packs/<name>/apply` refuses them with "create a new tenant". Recreate those
tenants fresh instead of migrating.

## Menus, actions and views (steps `menu` and `view`)

`menu` makes an entry of the tenant's menu and, with `model`, the window action it opens (`pack_<name>.action_<id>`): `name`, `parent` (a menu id of this pack or an external id), `sequence`, `groups` (empty: everybody) and, new, `viewTypes` (default list and form), `domain` (JSON terms the action applies) and `context`. The context accepts only `defaults` (an object of field values for new records), `lang` and `nx_*` keys that a screen reads (for example `nx_page` to pick a special page; `nx_work_queue: true` on a menu whose first view is kanban makes it a work queue: only stages with work, the next step on each card, no New button, and on phones no toolbar; `nx_page: "overview"` with `nx_cards` makes a page of numbers, each card `{label, model, domain?, sum?, period?: {field, range: today|week|month}, includeArchived?, action?}`); anything else is refused. `domain`, `context` and `viewTypes` need a `model`, and each is limited in size. `GET ui/action/<id>` returns them.

`view` writes a view of a model (`pack_<name>.view_<id>`): `model`, `type` (list, form, search, kanban, calendar, pivot, graph, gantt, map), `priority` (lower wins, default 16), `groups` (empty: everybody) and either an `arch` tree `{tag, attrs, children}` or `inherit: {from, patches}` (patches as the engine understands them: `target` selector, `position`, `node` or `attrs`). The user gets the view with the lowest priority among those of the groups they belong to, so a view for a role has a lower priority than the view for everybody. At apply time the arch is checked against the model: an unknown `field` name, a bad `attrs.groups`, an unknown model or group, a missing or foreign parent view, patches that do not fit the parent, and size (600 nodes, 16 levels) are refused with a Thai and English message. The engine itself drops from a served view the fields a user may not see (`groups` on a field) and the nodes whose `attrs.groups` the user lacks, but it does not drop a many2one or one2many whose target model the user may not read, so a view for sales must not list such a field. Both steps are idempotent (an identical entry is left alone; objects are compared regardless of key order). Re-applying rewrites a pack menu, action or view that an administrator changed by hand (the pack owns its own ids), so keep your own views and menus under other ids. A domain (an action's, or a view filter's) is compiled against the model when it is applied, so an unknown field or operator fails at once and not when somebody opens the screen, and context and domain may nest at most 8 levels.

- `POST studio/menu` (Settings administrators, like all of Studio): `{model, name?, parent?, sequence?, groups?, viewTypes?, domain?, context?}` gives a model created in Studio an app menu `studio.menu_app_<model>` opening the window action `studio.action_app_<model>` (the same limits as the pack `menu` step; `name` defaults to the model's description; `parent` is an existing menu, never the menu itself or one of its own children). Posting again with the same body changes nothing, with another body updates the same entry. Module models and protected models are refused. The menu shows only to users who may read the model: Studio models start Settings-only, so the administrator also adds an access right (`ir.model.access`) for the people who should use it. The screen then opens it like any pack menu, which is how a model made in Studio becomes usable without code.

## Format

```jsonc
{
  "name": "my_sales", "version": "1.0.0", "freshFrom": "1.0.0", "title": "...", "description": "...",
  "modules": ["base"],                                             // must be installed
  "requires": { "currency": "USD", "packs": ["my_base", { "name": "my_other", "minVersion": "1.0.0" }] }, // optional prerequisites
  "params": { "company": { "model": "res.company", "label": "..." } },
  "steps": [                                                       // applied in order
    { "model":  { "name": "x_order", "description": "Orders" } },  // POST /api/studio/model rules
    { "field":  { "model": "x_order", "name": "x_state", "type": "selection", "selection": [["draft", "Draft"]] } },  // POST /api/studio/field rules
    { "recName": { "model": "x_order", "field": "x_name" } },     // the field that names the records
    { "activeField": { "model": "x_order", "field": "x_active" } }, // the boolean field that archives records (needs default: true)
    { "fieldGroups": { "model": "x_order", "field": "x_cost", "groups": ["my_sales.manager"] } }, // restrict an existing custom field to groups (null clears)
    { "expressions": { "model": "x_order", "onchange": { "x_partner_id": "[['x_name', x_partner_id.name]]" }, "constraints": [{ "name": "x_amount_positive", "expression": "x_amount >= 0", "fields": ["x_amount"] }] } }, // merged into this model's hooks
    { "record": { "id": "group_seller", "model": "res.groups", "values": { "name": "Seller", "code": "my_sales.seller" }, "noupdate": false, "perCompany": false } },
    { "record": { "id": "acc_2110", "model": "x_account", "perCompany": true, "noupdate": true, "adoptBy": ["x_code", "x_company_id"], "values": { ... } } }, // adoptBy: when the external id is not bound yet, bind it to the one existing record whose listed fields equal the resolved values (several matches fail); each adoptBy field must exist on the model and be in values
    { "update": { "model": "res.company", "target": { "$param": "company" }, "values": { ... } } },
    { "update": { "model": "x_order", "domain": [["x_company_id", "=", false]], "values": { "x_company_id": { "$param": "company" } } } }, // data backfill: every matching record (archived included); no match is a no-op. Needs at least one domain term, and only writes custom x_* models (or sets automation_only: true on ir.actions.server)
    { "menu":   { "id": "orders", "name": "Orders", "model": "x_order", "sequence": 20, "groups": ["my_sales.seller"] } },  // nx_menu row, plus a window action when model is given
    { "view":   { "id": "order_list", "model": "x_order", "type": "list", "arch": { "tag": "list", "children": [] } } }
  ]
}
```

Special values, usable anywhere inside `values` and `target`:

| Form | Meaning |
|---|---|
| `{ "$ref": "acc_2201" }` | Id of a record created by this pack. The per-company record is used first, then the global one. |
| `{ "$ref": "module.name" }` | Id behind any external id. |
| `{ "$refOptional": "stage_lost" }` | Like `$ref`, but `false` when the external id is unbound or its record was deleted (for upgrade backfill domains). |
| `{ "$param": "company" }` | A parameter given when the pack is applied. |
| `{ "$search": { "model": "...", "domain": [...] } }` | Id of the one matching record. Archived records are included; zero or several matches are an error. |
| `{ "$jsonText": <value> }` | The value serialized as a JSON string, for text fields such as `values_json` or `domain_force`. |

`importNames` (optional, next to `params`) lists the words people use as column titles in their own Excel files,
per model and field: `"importNames": { "x_order": { "x_name": ["Order no.", "เลขที่"] } }`. The import screen uses
them to match columns by itself. They are read from the packs applied in the tenant, need no re-apply, and never
decide anything: the person importing still sees and can change every match. Field names and labels win over them.

External ids are stored as `pack_<name>.<id>`, and per-company records as `pack_<name>_c<company>.<id>`.

`expressions` uses the same NX-Expr onchange and constraint definitions as Studio. The model must be
a custom model declared by a `model` step of the same pack, and referenced fields are validated when
the pack is applied. The step merges by key: the pack owns only the onchange fields and constraint
names it lists, and re-applying it restores those entries while keeping hooks added in Studio or by
another pack. The step is idempotent and never removes hooks, records or fields.
Ownership is by model name and hook key: a Studio hook with the same onchange field or constraint name
is overwritten on re-apply, and a hook dropped from a later pack version stays until removed in Studio.

## Archiving (step `activeField`)

`{ "activeField": { "model": "x_order", "field": "x_active" } }` makes `x_active` the archive flag of a custom model of the pack (`field: null` clears it). Put it right after the model's field (and recName) steps: it joins the schema batch only while it is contiguous with that run, and a step that comes before its field is refused ("does not exist yet"). Search, name search, counts and grouping then hide records whose flag is not true, unless the caller asks for archived records (`activeTest: false`); reading a record by id still works. Re-applying is idempotent, and turning the flag on for a model that already has rows sets NULL to true (false stays archived).

- **The flag field must be a stored boolean with `default: true`.** The step is refused otherwise: a record created without a value would store NULL and be hidden at once.
- **The flag must stay writable by users:** `readonly: true` and `writeGroups` on the flag field are refused, because users archive a record by writing it.
- **Switching or clearing does not carry archived state.** A model that already archives with one field cannot be switched to another field in one step: the step is refused, and the pack must clear it first (`"field": null`). Clearing makes every row visible again, including rows that were archived, and the next flag starts from its own values (NULL becomes true, false stays archived).
- **A pack cannot change the default of an existing field.** A field step on an existing field does not change its `default` (the same-definition check ignores it), so an existing boolean without `default: true` cannot be made a flag by a pack; add a new flag field with `default: true` and migrate the values.
- **Export skips a flag that the step would refuse.** `GET /api/packs/export` leaves out the `activeField` step when the Studio flag lacks `default: true`, is readonly or has `writeGroups`, so the exported pack applies; the importing tenant then has no archive for that model until the flag field is fixed.
- **Unique indexes are full-table.** An archived record keeps occupying its unique key, so a value may be "taken" by an archived record; word the error or the field help accordingly.
- Users cannot link a new or changed many2one to an archived record; server scripts can, and read archived rows with `activeTest: false` in their `search` options.
- **Pack scripts read by id with `activeTest: false`.** A lookup by id of a model that archives (`env.model("x_product").search([["id", "in", ids]], { fields, activeTest: false })`) must pass `activeTest: false`, otherwise an archived record looks "not found" to a script that serves an old document. A script that copies a default from another record into a new link (a product tax or unit onto a line) must check that the default is not archived and raise a bilingual TH/EN error: scripts bypass the archived-link guard, and a link the record already holds is kept. Never copy a user-chosen id without looking it up. Lookups of rules that are filtered on purpose (pricelist rules, for example) keep the default and skip archived rows.
- **Re-applying on an existing tenant backfills once.** The first apply of an `activeField` step on a model that already has rows sets NULL to true; after that the flag is never changed by the pack.
- **Out of scope.** `x_account`, `x_journal` and the `x_stock_*` models keep their own state fields and have no archive flag in these packs. `th_product` and `th_sales` have no unique index on a product code or name; if one is added later it is full-table, so its message must say that the value is used by an archived record.
- **Template cascade (`th_product`).** Archiving or unarchiving an `x_product_template` archives or unarchives all of its variants (automation `th_product.template_archive_sync`), and an automation on `x_product` (`th_product.variant_unarchive_guard`) refuses unarchiving a variant while its template is archived. It is an automation, not a pack constraint: a constraint on the template state would also fail while the template is being archived, before the cascade has archived the variants.
  - **Unarchiving a template also reactivates variants that were archived one by one:** the cascade makes every variant follow the template, it does not remember which variants were archived on their own.
  - **Who can archive:** only `th_sales.manager` and `base.group_system`; other users are refused by access rights.
  - **Cap: 400 variants per save.** Server scripts share a quota of 1000 rows per run. The cascade reads only the variants that have to change (archiving: the active ones, unarchiving: all archived ones of the template, also those archived one by one) and writes them once per direction, so one save costs about `templates + 2 × variants + 3` rows: the cascade handles at most 400 variants, fewer when many templates are saved in one write (`(1000 - templates - 3) / 2`, for example 373 for 250 templates). Above the cap the save is refused before anything is written, with a bilingual TH/EN error that names the cap.
  - **The cap counts archived variants too in the unarchive direction.** A template can be archived when at most 400 of its variants are active, but unarchiving it has to change every archived variant, including the ones archived before and the ones moved or added while it was archived. So a template that could be archived is not always one that can be unarchived. The guard does not fire on create, so `su`, a script, an import or SQL can add an active or archived variant under an archived template and push the total over the cap.
  - **If unarchiving a template is refused as over the cap** (unarchiving the variants one by one is refused by the guard while the template is archived, so the error asks for an administrator): an administrator either moves variants to another template by writing `x_template_id` on them until at most 400 remain, then unarchives the template, or switches off the automation `th_product.template_archive_sync` (`active` = false on `ir.automation`), unarchives the template and its variants themselves, and switches the automation on again. Both are covered by tests (`th-archive-cascade.test.ts`, 8h).
  - **The guard does not fire on create:** a variant created with `x_active: false` under an archived template is accepted.
