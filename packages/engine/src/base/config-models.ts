import type { AccessRule, ModelDef, RecordRule } from '../contracts/index.js';
import {
  checkAutomationRecords, checkButtonRecords, checkConfigParameters, checkServerActionRecords, computeNumberNextActual, checkCronRecords,
  checkDefaults, checkSequenceRanges, checkSequences,
  computeCronNextRun, computeCronLastRun, computeCronLastError, runCronNow,
  computeAutomationLastRun, computeAutomationLastError,
} from '../services/config.js';
import { checkAccessRecords, checkRuleRecords } from '../security/records.js';
import { checkLifecycleRecords, dateLockAccess, dateLockModels, fieldLockAccess, fieldLockModels } from '../policy/index.js';
import { transitionModels, transitionAccess } from '../policy/transition.js';
import { matchModels, matchAccess } from '../policy/matching.js';
import { webhookModels, webhookAccess } from '../services/webhook.js';

const all = { read: true, write: true, create: true, unlink: true };
const SYSTEM = 'base.group_system';

/**
 * Configuration stored as ordinary records (Odoo ir.sequence / ir.config_parameter / ir.default /
 * ir.cron / base.automation concepts). They are edited through the generic ORM/API; the engine
 * services read them at run time. Every create/write is validated by the services' own rules.
 */
export const configModels: ModelDef[] = [
  ...transitionModels,
  ...matchModels,
  ...dateLockModels,
  ...fieldLockModels,
  ...webhookModels,
  {
    name: 'ir.sequence', origin: 'module', module: 'base', order: 'code asc, id asc', description: 'Sequence',
    fields: {
      name: { type: 'char', required: true },
      code: { type: 'char', required: true, index: true },
      prefix: { type: 'char', help: 'Supports %(year)s, %(month)s, %(day)s, %(y)s, %(doy)s, %(woy)s, %(weekday)s, %(h24)s, %(h12)s, %(min)s, %(sec)s and range_* variants' },
      suffix: { type: 'char' },
      padding: { type: 'integer', default: 5, required: true },
      number_next: { type: 'integer', default: 1, required: true, string: 'Next Number' },
      number_next_actual: { type: 'integer', compute: computeNumberNextActual, store: false, string: 'Actual Next Number' },
      number_increment: { type: 'integer', default: 1, required: true, string: 'Step' },
      implementation: {
        type: 'selection', required: true, default: 'standard',
        selection: [['standard', 'Standard'], ['no_gap', 'No gap']],
        help: 'Standard numbers are never rolled back (gaps possible, no locking); No gap locks the counter until commit.',
      },
      company_id: { type: 'many2one', comodel: 'res.company', ondelete: 'cascade' },
      use_date_range: { type: 'boolean', default: false, string: 'Use sub-sequences per date range' },
      date_range_period: { type: 'selection', default: 'year', selection: [['year', 'Yearly'], ['month', 'Monthly']] },
      date_range_ids: { type: 'one2many', comodel: 'ir.sequence.date_range', inverseName: 'sequence_id' },
      active: { type: 'boolean', default: true },
    },
    constraints: [{ name: 'ir_sequence_valid', check: checkSequences }],
  },
  {
    name: 'ir.sequence.date_range', origin: 'module', module: 'base', order: 'date_from desc, id desc', description: 'Sequence Date Range',
    fields: {
      sequence_id: { type: 'many2one', comodel: 'ir.sequence', required: true, ondelete: 'cascade' },
      date_from: { type: 'date', required: true },
      date_to: { type: 'date', required: true },
      number_next: { type: 'integer', default: 1, required: true, string: 'Next Number' },
      number_next_actual: { type: 'integer', compute: computeNumberNextActual, store: false, string: 'Actual Next Number' },
    },
    constraints: [
      { name: 'ir_sequence_date_range_uniq', sql: 'UNIQUE(sequence_id, date_from)' },
      { name: 'ir_sequence_date_range_valid', check: checkSequenceRanges },
    ],
  },
  {
    name: 'ir.config_parameter', origin: 'module', module: 'base', order: 'key asc', recName: 'key', description: 'System Parameter',
    fields: {
      key: { type: 'char', required: true, unique: true },
      value: { type: 'text' },
      is_public: { type: 'boolean', default: false, string: 'Readable by all users' },
    },
    constraints: [{ name: 'ir_config_parameter_valid', check: checkConfigParameters }],
  },
  {
    name: 'ir.default', origin: 'module', module: 'base', order: 'model_name asc, field_name asc, id asc', description: 'Default Value',
    fields: {
      model_name: { type: 'char', required: true, index: true },
      field_name: { type: 'char', required: true },
      value_json: { type: 'text', required: true, string: 'Value (JSON)' },
      user_id: { type: 'many2one', comodel: 'res.users', ondelete: 'cascade' },
      company_id: { type: 'many2one', comodel: 'res.company', ondelete: 'cascade' },
    },
    constraints: [{ name: 'ir_default_valid', check: checkDefaults }],
  },
  {
    name: 'ir.cron', origin: 'module', module: 'base', order: 'key asc', description: 'Scheduled Action',
    fields: {
      name: { type: 'char' },
      key: { type: 'char', required: true, unique: true },
      interval_number: { type: 'integer', required: true, default: 1 },
      interval_type: {
        type: 'selection', required: true, default: 'hours',
        selection: [['seconds', 'Seconds'], ['minutes', 'Minutes'], ['hours', 'Hours'], ['days', 'Days'], ['weeks', 'Weeks']],
      },
      nextcall: { type: 'datetime', string: 'Next Execution' },
      next_run: { type: 'datetime', compute: computeCronNextRun, store: false, readonly: true, string: 'Next Run' },
      last_run: { type: 'datetime', compute: computeCronLastRun, store: false, readonly: true, string: 'Last Run' },
      last_error: { type: 'text', compute: computeCronLastError, store: false, readonly: true, string: 'Last Error' },
      action: { type: 'char', string: 'Server Action' },
      builder_json: { type: 'text', string: 'Editor Draft', help: 'What the rule editor of the Automation page built this from (JSON)' },
      builtin: { type: 'selection', selection: [['automation.on_time', 'Time-based automation rules']] },
      user_id: { type: 'many2one', comodel: 'res.users', ondelete: 'restrict' },
      active: { type: 'boolean', default: true },
    },
    methods: {
      run_now: runCronNow,
    },
    constraints: [
      { name: 'ir_cron_schedule', check: (records) => checkCronRecords(records, false),
        fields: ['key', 'interval_number', 'interval_type', 'action', 'builtin', 'user_id', 'active'] },
      { name: 'ir_cron_nextcall', check: (records) => checkCronRecords(records, true), fields: ['nextcall'] },
    ],
  },
  {
    name: 'ir.automation', origin: 'module', module: 'base', order: 'key asc', description: 'Automation Rule',
    fields: {
      name: { type: 'char' },
      key: { type: 'char', required: true, unique: true },
      model_name: { type: 'char', required: true },
      trigger: {
        type: 'selection', required: true,
        selection: [['on_create', 'On creation'], ['on_write', 'On update'], ['on_create_or_write', 'On creation & update'],
          ['on_unlink', 'On deletion'], ['on_change_fields', 'On field change'], ['on_time', 'Based on date field']],
      },
      trigger_field_names: { type: 'char', help: 'Comma-separated field names (on_change_fields)' },
      filter_pre_domain: { type: 'text', help: 'JSON domain matched before the update' },
      filter_domain: { type: 'text', help: 'JSON domain matched after the change' },
      builder_json: { type: 'text', string: 'Editor Draft', help: 'What the rule editor of the Automation page built this from (JSON)' },
      action: { type: 'char', required: true, string: 'Server Action' },
      date_field: { type: 'char' },
      delay_minutes: { type: 'integer', default: 0 },
      run_as: {
        type: 'selection', default: 'caller', string: 'Run As',
        selection: [['caller', 'Triggering user'], ['system', 'Triggering user, elevated for listed models']],
        help: "'system' lets the action read and write the elevated models past the user's ACL; record rules and companies still apply",
      },
      elevated_models: { type: 'text', help: 'JSON list of models the action may access past the ACL (run_as system only)' },
      last_run: { type: 'datetime', compute: computeAutomationLastRun, store: false, readonly: true, string: 'Last Run' },
      last_error: { type: 'text', compute: computeAutomationLastError, store: false, readonly: true, string: 'Last Error' },
      active: { type: 'boolean', default: true },
    },
    constraints: [{ name: 'ir_automation_valid', check: checkAutomationRecords }],
  },
  {
    name: 'ir.actions.server', origin: 'module', module: 'base', order: 'key asc', description: 'Server Action',
    fields: {
      name: { type: 'char' },
      key: { type: 'char', required: true, unique: true },
      model_name: { type: 'char', string: 'Model' },
      automation_only: { type: 'boolean', default: false, help: 'Runs only from an automation rule, never from a button, API call or script' },
      type: {
        type: 'selection', required: true, default: 'update_record',
        selection: [['update_record', 'Update record'], ['create_record', 'Create record'], ['post_message', 'Post message'],
          ['multi', 'Multiple actions'], ['script', 'Execute code'], ['call_method', 'Call method'], ['transition', 'Run transition'], ['match', 'Match records'], ['unmatch', 'Unmatch records'],
          ['webhook', 'Send webhook'], ['send_mail', 'Send email'], ['mail_template', 'Queue mail template'], ['report', 'Run report']],
      },
      lines_field: { type: 'char', string: 'Lines Field', help: 'Create record: one2many field of the created model filled from the lines mapping' },
      lines_source: { type: 'char', string: 'Lines Source', help: 'Create record: NX-Expr list on the record, e.g. record.x_line_ids' },
      lines_values_json: { type: 'text', string: 'Line Values (JSON)', help: 'JSON object: child field -> NX-Expr, with line and record in scope' },
      then_transition: { type: 'char', help: 'Create record: transition key run atomically on the created records' },
      method: { type: 'char', help: 'Call method: model method (must be in the module callable allowlist)' },
      args_json: { type: 'text', string: 'Method Arguments (JSON)', help: 'Call method: JSON list of NX-Expr strings' },
      transition: { type: 'char', help: 'Run transition: ir.transition key on the action model' },
      match_rule: { type: 'char', help: 'Match/unmatch: ir.match.rule key on the action model' },
      webhook_destination: { type: 'char', help: 'Webhook: code of a destination configured for this tenant' },
      template_ref: { type: 'char', string: 'Email Template', help: 'Send/queue email: mail.template xmlId or id' },
      report_ref: { type: 'char', string: 'Report', help: 'Run report: ir.actions.report xmlId, report action xmlId, or id' },
      report_format: { type: 'selection', selection: [['html', 'HTML'], ['pdf', 'PDF']], default: 'html', string: 'Report Format' },
      values_json: { type: 'text', string: 'Field Values (JSON)', help: 'JSON object: field name -> NX-Expr (update/create record)' },
      target_model: { type: 'char', string: 'Target Model', help: 'Create record: model to create in (defaults to Model)' },
      message: { type: 'text', help: 'Post message: NX-Expr producing the text' },
      child_keys: { type: 'char', string: 'Child Actions', help: 'Multiple actions: comma-separated server action keys, run in order' },
      code: { type: 'text', help: 'Execute code: sandboxed JavaScript (records = { model, ids })' },
      active: { type: 'boolean', default: true },
    },
    constraints: [{ name: 'ir_actions_server_valid', check: checkServerActionRecords }],
  },
  {
    name: 'ir.button', origin: 'module', module: 'base', order: 'model_name asc, id asc', description: 'Button',
    fields: {
      name: { type: 'char' },
      model_name: { type: 'char', required: true, string: 'Model' },
      action: { type: 'char', string: 'Server Action' },
      method: { type: 'char', string: 'Model Method' },
      guard: { type: 'text', help: 'NX-Expr that must be true for every record (e.g. state == \'draft\')' },
      kind: {
        type: 'selection', default: 'secondary', string: 'Kind',
        selection: [['primary', 'Primary (next step)'], ['secondary', 'Secondary'], ['warning', 'Warning (send back)'], ['danger', 'Danger (cancel / irreversible)']],
        help: 'How the screen presents the button: colour by meaning; danger always asks for confirmation',
      },
      confirm: { type: 'char', string: 'Confirmation', help: 'When set, the screen asks this question before running the button' },
      lock_records: {
        type: 'boolean', default: false, string: 'Lock Records First',
        help: 'Lock target records before running the button (prevents FK lock-upgrade deadlocks when child rows are inserted first)',
      },
      group_ids: {
        type: 'many2many', comodel: 'res.groups', string: 'Groups',
        help: 'Empty: any user with record read access can run the button; non-empty: caller must belong to at least one listed group',
        relationTable: 'ir_button_group_rel', column1: 'button_id', column2: 'group_id',
      },
    },
    constraints: [{ name: 'ir_button_valid', check: checkButtonRecords }],
  },
  {
    name: 'ir.model.access', origin: 'module', module: 'base', order: 'model_name asc, id asc', description: 'Access Right',
    fields: {
      name: { type: 'char', required: true },
      model_name: { type: 'char', required: true, string: 'Model' },
      group_id: { type: 'many2one', comodel: 'res.groups', ondelete: 'restrict', required: true, string: 'Group' },
      perm_read: { type: 'boolean', default: false, string: 'Read' },
      perm_write: { type: 'boolean', default: false, string: 'Write' },
      perm_create: { type: 'boolean', default: false, string: 'Create' },
      perm_unlink: { type: 'boolean', default: false, string: 'Delete' },
      active: { type: 'boolean', default: true },
    },
    constraints: [{ name: 'ir_model_access_valid', check: checkAccessRecords }],
  },
  {
    name: 'ir.rule', origin: 'module', module: 'base', order: 'model_name asc, id asc', description: 'Record Rule',
    fields: {
      name: { type: 'char', required: true },
      model_name: { type: 'char', required: true, string: 'Model' },
      group_ids: {
        type: 'many2many', comodel: 'res.groups', string: 'Groups', help: 'Empty: global rule (applies to every user, ANDed)',
        relationTable: 'ir_rule_group_rel', column1: 'rule_id', column2: 'group_id',
      },
      domain_force: {
        type: 'text', string: 'Domain',
        help: 'JSON domain (values may be {"$ctx": "uid" | "company_id" | "company_ids" | "group_codes"}) or an NX-Expr returning a domain',
      },
      perm_read: { type: 'boolean', default: true, string: 'Read' },
      perm_write: { type: 'boolean', default: true, string: 'Write' },
      perm_create: { type: 'boolean', default: true, string: 'Create' },
      perm_unlink: { type: 'boolean', default: true, string: 'Delete' },
      field_names: {
        type: 'json', string: 'Written Fields',
        help: 'Optional list of fields of the model: the rule then applies to write / create only when one of them is in the written values (read and delete must be off)',
      },
      active: { type: 'boolean', default: true },
    },
    constraints: [{ name: 'ir_rule_valid', check: checkRuleRecords }],
  },
  {
    name: 'ir.lifecycle', origin: 'module', module: 'base', order: 'model asc, id asc', recName: 'model', description: 'Lifecycle Policy',
    fields: {
      model: { type: 'char', required: true, unique: true, string: 'Model', help: 'Technical name of the model whose records are locked by state' },
      state_field: { type: 'char', string: 'State Field', help: 'Selection field holding the state; leave empty on a child model that only declares engine fields' },
      initial_state: { type: 'char', string: 'Initial State', help: 'State every new record must start in' },
      locks: {
        type: 'json', string: 'Locks',
        help: 'List of {"states": [...], "writable": [fields], "unlink": false, "frozen_children": [one2many fields]}; fields not listed cannot change while the record is in those states',
      },
      transition_only: { type: 'json', string: 'Transition-only Fields', help: 'List of fields that only a transition may change (the state field always is)' },
      engine_fields: { type: 'json', string: 'Engine Fields', help: 'List of fields maintained by the engine only (numbers, residuals, links)' },
      active: { type: 'boolean', default: true },
    },
    constraints: [{ name: 'ir_lifecycle_valid', check: checkLifecycleRecords }],
  },
];

export const configAccess: AccessRule[] = [
  ...transitionAccess,
  ...matchAccess,
  ...dateLockAccess,
  ...fieldLockAccess,
  ...webhookAccess,
  { model: 'ir.sequence', group: SYSTEM, perms: all },
  { model: 'ir.sequence.date_range', group: SYSTEM, perms: all },
  { model: 'ir.config_parameter', group: SYSTEM, perms: all },
  { model: 'ir.default', group: 'base.group_user', perms: all },
  { model: 'ir.default', group: SYSTEM, perms: all },
  { model: 'ir.cron', group: SYSTEM, perms: all },
  { model: 'ir.automation', group: SYSTEM, perms: all },
  { model: 'ir.actions.server', group: SYSTEM, perms: all },
  { model: 'ir.button', group: SYSTEM, perms: all },
  { model: 'ir.model.access', group: SYSTEM, perms: all },
  { model: 'ir.rule', group: SYSTEM, perms: all },
  { model: 'ir.lifecycle', group: SYSTEM, perms: all },
];

export const configRules: RecordRule[] = [
  // users see shared defaults and their own; they may only create/change/delete their own user-scoped ones
  {
    name: 'ir_default_user_read', model: 'ir.default', groups: ['base.group_user'],
    perms: { read: true, write: false, create: false, unlink: false },
    domain: ['|', ['user_id', '=', false], ['user_id', '=', { $ctx: 'uid' } as never]],
  },
  {
    name: 'ir_default_user_own', model: 'ir.default', groups: ['base.group_user'],
    perms: { read: false, write: true, create: true, unlink: true }, domain: [['user_id', '=', { $ctx: 'uid' } as never]],
  },
  { name: 'ir_default_system', model: 'ir.default', groups: [SYSTEM], perms: all, domain: [] },
];
