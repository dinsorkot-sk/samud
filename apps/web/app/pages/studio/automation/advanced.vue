<script setup lang="ts">
import type { TableColumn, TabsItem } from '@nuxt/ui';
import { ApiError } from '~/composables/useApi';

definePageMeta({
  layout: 'app',
  middleware: ['auth', 'admin'],
});

useSeoMeta({
  title: 'Automation — Studio — SAMUD ERP',
});

// -----------------
// Types
// -----------------
interface SearchReadResponse<T> {
  records: T[];
  length: number;
}

interface StudioModelSummary {
  name: string;
  description?: string | null;
}

interface UserOption {
  id: number;
  name: string;
  login: string;
}

interface IrCronRecord {
  id: number;
  name?: string | null;
  key: string;
  interval_number: number;
  interval_type: 'seconds' | 'minutes' | 'hours' | 'days' | 'weeks';
  nextcall?: string | null;
  next_run?: string | null;
  last_run?: string | null;
  last_error?: string | null;
  action?: string | null;
  builtin?: 'automation.on_time' | null;
  user_id?: number | [number, string] | null;
  active: boolean;
}

interface IrAutomationRecord {
  id: number;
  name?: string | null;
  key: string;
  model_name: string;
  trigger: 'on_create' | 'on_write' | 'on_create_or_write' | 'on_unlink' | 'on_change_fields' | 'on_time';
  trigger_field_names?: string | null;
  filter_pre_domain?: string | null;
  filter_domain?: string | null;
  action: string;
  date_field?: string | null;
  delay_minutes?: number | null;
  run_as?: 'caller' | 'system' | null;
  elevated_models?: string | null;
  last_run?: string | null;
  last_error?: string | null;
  active: boolean;
}

type ServerActionType =
  | 'update_record'
  | 'create_record'
  | 'post_message'
  | 'multi'
  | 'script'
  | 'call_method'
  | 'transition'
  | 'match'
  | 'unmatch'
  | 'webhook'
  | 'send_mail'
  | 'mail_template'
  | 'report';

interface IrServerActionRecord {
  id: number;
  name?: string | null;
  key: string;
  model_name?: string | null;
  type: ServerActionType;
  values_json?: string | null;
  target_model?: string | null;
  message?: string | null;
  child_keys?: string | null;
  code?: string | null;
  method?: string | null;
  args_json?: string | null;
  transition?: string | null;
  match_rule?: string | null;
  webhook_destination?: string | null;
  template_ref?: string | null;
  report_ref?: string | null;
  report_format?: 'html' | 'pdf' | null;
  automation_only?: boolean;
  active: boolean;
}

interface CronRunNowResult {
  id: number;
  key: string;
  ok: boolean;
  error: string | null;
}

// -----------------
// Constants & Tabs
// -----------------
const INTERVAL_TYPES = [
  { label: 'Seconds', value: 'seconds' },
  { label: 'Minutes', value: 'minutes' },
  { label: 'Hours', value: 'hours' },
  { label: 'Days', value: 'days' },
  { label: 'Weeks', value: 'weeks' },
] as const;

const TRIGGER_OPTIONS = [
  { label: 'On creation (on_create)', value: 'on_create' },
  { label: 'On update (on_write)', value: 'on_write' },
  { label: 'On creation & update (on_create_or_write)', value: 'on_create_or_write' },
  { label: 'On deletion (on_unlink)', value: 'on_unlink' },
  { label: 'On field change (on_change_fields)', value: 'on_change_fields' },
  { label: 'Based on date field (on_time)', value: 'on_time' },
] as const;

const RUN_AS_OPTIONS = [
  { label: 'Triggering user (caller)', value: 'caller' },
  { label: 'Elevated for listed models (system)', value: 'system' },
] as const;

const SERVER_ACTION_TYPES = [
  { label: 'Update record', value: 'update_record' },
  { label: 'Create record', value: 'create_record' },
  { label: 'Post message', value: 'post_message' },
  { label: 'Multiple actions', value: 'multi' },
  { label: 'Execute code (QuickJS)', value: 'script' },
  { label: 'Call method', value: 'call_method' },
  { label: 'Run transition', value: 'transition' },
  { label: 'Match records', value: 'match' },
  { label: 'Unmatch records', value: 'unmatch' },
  { label: 'Send webhook', value: 'webhook' },
  { label: 'Send email', value: 'send_mail' },
  { label: 'Queue mail template', value: 'mail_template' },
  { label: 'Run report', value: 'report' },
] as const;

const REPORT_FORMATS = [
  { label: 'HTML', value: 'html' },
  { label: 'PDF', value: 'pdf' },
] as const;

const tabs: TabsItem[] = [
  { label: 'Scheduled Actions', value: 'cron', icon: 'i-lucide-clock', slot: 'cron' },
  { label: 'Automated Rules', value: 'rules', icon: 'i-lucide-zap', slot: 'rules' },
  { label: 'Server Actions', value: 'actions', icon: 'i-lucide-terminal', slot: 'actions' },
];
const activeTab = ref('cron');

const api = useApi();
const toast = useToast();

// -----------------
// Helpers
// -----------------
function formatDateTime(value?: string | null): string {
  if (!value) return '—';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return String(value);
  return d.toLocaleString();
}

function toDatetimeLocal(value?: string | null): string {
  if (!value) return '';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function userIdOf(val: number | [number, string] | null | undefined): number | null {
  if (typeof val === 'number') return val;
  if (Array.isArray(val) && typeof val[0] === 'number') return val[0];
  return null;
}

function triggerLabel(trigger: string): string {
  const map: Record<string, string> = {
    on_create: 'On create',
    on_write: 'On write',
    on_create_or_write: 'On create/write',
    on_unlink: 'On delete',
    on_change_fields: 'On field change',
    on_time: 'On time',
  };
  return map[trigger] ?? trigger;
}

// -----------------
// Data Loading
// -----------------
const crons = ref<IrCronRecord[]>([]);
const rules = ref<IrAutomationRecord[]>([]);
const serverActions = ref<IrServerActionRecord[]>([]);
const models = ref<StudioModelSummary[]>([]);
const users = ref<UserOption[]>([]);

const loading = ref(false);
const loadError = ref<string | null>(null);

const modelOptions = computed(() =>
  models.value.map((m) => ({
    label: m.description ? `${m.name} (${m.description})` : m.name,
    value: m.name,
  })),
);

const userOptions = computed(() =>
  users.value.map((u) => ({
    label: `${u.name} (${u.login})`,
    value: String(u.id),
  })),
);

const actionOptions = computed(() =>
  serverActions.value
    .filter((a) => a.active !== false)
    .map((a) => ({
      label: a.name ? `${a.key} — ${a.name}` : a.key,
      value: a.key,
    })),
);

function userLabel(val: number | [number, string] | null | undefined): string {
  const id = userIdOf(val);
  if (id === null) return '—';
  const found = users.value.find((u) => u.id === id);
  return found ? `${found.name} (${found.login})` : `User #${id}`;
}

async function loadAll() {
  loading.value = true;
  loadError.value = null;
  try {
    const [cronRes, ruleRes, actionRes, modelsRes, usersRes] = await Promise.all([
      api.post<SearchReadResponse<IrCronRecord>>('/model/ir.cron/search_read', {
        domain: [],
        fields: [
          'name', 'key', 'interval_number', 'interval_type', 'nextcall',
          'next_run', 'last_run', 'last_error', 'action', 'builtin', 'user_id', 'active',
        ],
        limit: 200,
        order: 'key asc',
        context: { activeTest: false },
      }),
      api.post<SearchReadResponse<IrAutomationRecord>>('/model/ir.automation/search_read', {
        domain: [],
        fields: [
          'name', 'key', 'model_name', 'trigger', 'trigger_field_names',
          'filter_pre_domain', 'filter_domain', 'action', 'date_field',
          'delay_minutes', 'run_as', 'elevated_models', 'last_run', 'last_error', 'active',
        ],
        limit: 200,
        order: 'key asc',
        context: { activeTest: false },
      }),
      api.post<SearchReadResponse<IrServerActionRecord>>('/model/ir.actions.server/search_read', {
        domain: [],
        fields: [
          'name', 'key', 'model_name', 'type', 'values_json', 'target_model',
          'message', 'child_keys', 'code', 'method', 'args_json', 'transition',
          'match_rule', 'webhook_destination', 'template_ref', 'report_ref',
          'report_format', 'automation_only', 'active',
        ],
        limit: 200,
        order: 'key asc',
        context: { activeTest: false },
      }),
      api.get<{ models: StudioModelSummary[] }>('/studio/models'),
      api.post<SearchReadResponse<UserOption>>('/model/res.users/search_read', {
        domain: [['active', '=', true]],
        fields: ['name', 'login'],
        limit: 200,
        order: 'name asc',
      }),
    ]);

    crons.value = cronRes.records ?? [];
    rules.value = ruleRes.records ?? [];
    serverActions.value = actionRes.records ?? [];
    models.value = modelsRes.models ?? [];
    users.value = usersRes.records ?? [];
  } catch (err: unknown) {
    loadError.value = err instanceof ApiError ? err.message : 'Unable to load automation configuration.';
  } finally {
    loading.value = false;
  }
}

onMounted(() => {
  void loadAll();
});

// -----------------
// Active Toggle Helper
// -----------------
const togglingKey = ref<string | null>(null);

async function toggleActive(model: 'ir.cron' | 'ir.automation' | 'ir.actions.server', id: number, nextValue: boolean) {
  const key = `${model}:${id}`;
  togglingKey.value = key;
  try {
    await api.post(`/model/${model}/write`, {
      ids: [id],
      values: { active: nextValue },
    });
    toast.add({
      title: nextValue ? 'Activated' : 'Deactivated',
      color: 'success',
      icon: 'i-lucide-check-circle',
    });
    await loadAll();
  } catch (err: unknown) {
    toast.add({
      title: 'Unable to update status',
      description: err instanceof ApiError ? err.message : 'Request failed.',
      color: 'error',
      icon: 'i-lucide-alert-circle',
    });
    await loadAll();
  } finally {
    togglingKey.value = null;
  }
}

// -----------------
// 1. Scheduled Actions (ir.cron)
// -----------------
const cronColumns: TableColumn<IrCronRecord>[] = [
  { accessorKey: 'name', header: 'Scheduled Action' },
  { accessorKey: 'action', header: 'Target' },
  { accessorKey: 'interval_number', header: 'Interval' },
  { accessorKey: 'next_run', header: 'Next / Last Run' },
  { accessorKey: 'last_error', header: 'Status' },
  { accessorKey: 'active', header: 'Active' },
  { id: 'actions', header: () => null },
];

const runningCronId = ref<number | null>(null);

async function runCronNow(row: IrCronRecord) {
  runningCronId.value = row.id;
  try {
    const res = await api.post<{ result: CronRunNowResult[] }>('/model/ir.cron/call/run_now', {
      ids: [row.id],
    });
    const outcome = res.result?.[0];
    if (outcome?.ok) {
      toast.add({
        title: 'Scheduled action executed',
        description: `${row.name || row.key} completed successfully.`,
        color: 'success',
        icon: 'i-lucide-check-circle',
      });
    } else {
      toast.add({
        title: 'Scheduled action failed',
        description: outcome?.error || 'Execution reported an error.',
        color: 'error',
        icon: 'i-lucide-alert-circle',
      });
    }
    await loadAll();
  } catch (err: unknown) {
    toast.add({
      title: 'Run Now failed',
      description: err instanceof ApiError ? err.message : 'Unable to trigger scheduled action.',
      color: 'error',
      icon: 'i-lucide-alert-circle',
    });
  } finally {
    runningCronId.value = null;
  }
}

const cronModalOpen = ref(false);
const cronEditingId = ref<number | null>(null);
const cronSaving = ref(false);
const cronError = ref<string | null>(null);

const cronForm = reactive({
  name: '',
  key: '',
  interval_number: 1,
  interval_type: 'hours' as IrCronRecord['interval_type'],
  targetMode: 'action' as 'action' | 'builtin',
  action: '',
  builtin: 'automation.on_time' as 'automation.on_time',
  user_id: '',
  nextcall: '',
  active: true,
});

function openCreateCron() {
  cronEditingId.value = null;
  cronError.value = null;
  cronForm.name = '';
  cronForm.key = '';
  cronForm.interval_number = 1;
  cronForm.interval_type = 'hours';
  cronForm.targetMode = 'action';
  cronForm.action = actionOptions.value[0]?.value ?? '';
  cronForm.builtin = 'automation.on_time';
  cronForm.user_id = userOptions.value[0]?.value ?? '';
  cronForm.nextcall = '';
  cronForm.active = true;
  cronModalOpen.value = true;
}

function openEditCron(row: IrCronRecord) {
  cronEditingId.value = row.id;
  cronError.value = null;
  cronForm.name = row.name ?? '';
  cronForm.key = row.key;
  cronForm.interval_number = row.interval_number;
  cronForm.interval_type = row.interval_type;
  cronForm.targetMode = row.builtin ? 'builtin' : 'action';
  cronForm.action = row.action ?? '';
  cronForm.builtin = row.builtin ?? 'automation.on_time';
  const uid = userIdOf(row.user_id);
  cronForm.user_id = uid !== null ? String(uid) : '';
  cronForm.nextcall = toDatetimeLocal(row.next_run ?? row.nextcall);
  cronForm.active = row.active;
  cronModalOpen.value = true;
}

async function saveCron() {
  cronError.value = null;
  const key = cronForm.key.trim();
  if (!key) {
    cronError.value = 'Job key is required (e.g. my_app.nightly_sync).';
    return;
  }
  if (!Number.isInteger(Number(cronForm.interval_number)) || Number(cronForm.interval_number) <= 0) {
    cronError.value = 'Interval must be a positive integer.';
    return;
  }
  if (cronForm.targetMode === 'action' && !cronForm.action.trim()) {
    cronError.value = 'Select or enter a server action key.';
    return;
  }
  if (!cronForm.user_id) {
    cronError.value = 'Select the user this job runs as.';
    return;
  }

  cronSaving.value = true;
  try {
    const values: Record<string, unknown> = {
      name: cronForm.name.trim() || key,
      interval_number: Number(cronForm.interval_number),
      interval_type: cronForm.interval_type,
      action: cronForm.targetMode === 'action' ? cronForm.action.trim() : false,
      builtin: cronForm.targetMode === 'builtin' ? cronForm.builtin : false,
      user_id: Number(cronForm.user_id),
      active: cronForm.active,
    };
    if (cronForm.nextcall) {
      const parsed = new Date(cronForm.nextcall);
      if (Number.isNaN(parsed.getTime())) {
        cronError.value = 'Next execution must be a valid date and time.';
        cronSaving.value = false;
        return;
      }
      values.nextcall = parsed.toISOString();
    }

    if (cronEditingId.value === null) {
      await api.post('/model/ir.cron/create', {
        values: { key, ...values },
      });
      toast.add({ title: 'Scheduled action created', color: 'success', icon: 'i-lucide-check-circle' });
    } else {
      await api.post('/model/ir.cron/write', {
        ids: [cronEditingId.value],
        values,
      });
      toast.add({ title: 'Scheduled action updated', color: 'success', icon: 'i-lucide-check-circle' });
    }
    cronModalOpen.value = false;
    await loadAll();
  } catch (err: unknown) {
    cronError.value = err instanceof ApiError ? err.message : 'Unable to save scheduled action.';
  } finally {
    cronSaving.value = false;
  }
}

// -----------------
// 2. Automated Rules (ir.automation)
// -----------------
const ruleColumns: TableColumn<IrAutomationRecord>[] = [
  { accessorKey: 'name', header: 'Rule' },
  { accessorKey: 'model_name', header: 'Model' },
  { accessorKey: 'trigger', header: 'Trigger' },
  { accessorKey: 'action', header: 'Server Action' },
  { accessorKey: 'run_as', header: 'Run As' },
  { accessorKey: 'last_error', header: 'Status' },
  { accessorKey: 'active', header: 'Active' },
  { id: 'actions', header: () => null },
];

const ruleModalOpen = ref(false);
const ruleEditingId = ref<number | null>(null);
const ruleSaving = ref(false);
const ruleError = ref<string | null>(null);

const ruleForm = reactive({
  name: '',
  key: '',
  model_name: '',
  trigger: 'on_create' as IrAutomationRecord['trigger'],
  trigger_field_names: '',
  filter_pre_domain: '',
  filter_domain: '',
  action: '',
  date_field: '',
  delay_minutes: 0,
  run_as: 'caller' as 'caller' | 'system',
  elevated_models: '',
  active: true,
});

const isWriteTrigger = computed(() =>
  ['on_write', 'on_create_or_write', 'on_change_fields'].includes(ruleForm.trigger),
);

function openCreateRule() {
  ruleEditingId.value = null;
  ruleError.value = null;
  ruleForm.name = '';
  ruleForm.key = '';
  ruleForm.model_name = modelOptions.value[0]?.value ?? '';
  ruleForm.trigger = 'on_create';
  ruleForm.trigger_field_names = '';
  ruleForm.filter_pre_domain = '';
  ruleForm.filter_domain = '';
  ruleForm.action = actionOptions.value[0]?.value ?? '';
  ruleForm.date_field = '';
  ruleForm.delay_minutes = 0;
  ruleForm.run_as = 'caller';
  ruleForm.elevated_models = '';
  ruleForm.active = true;
  ruleModalOpen.value = true;
}

function openEditRule(row: IrAutomationRecord) {
  ruleEditingId.value = row.id;
  ruleError.value = null;
  ruleForm.name = row.name ?? '';
  ruleForm.key = row.key;
  ruleForm.model_name = row.model_name;
  ruleForm.trigger = row.trigger;
  ruleForm.trigger_field_names = row.trigger_field_names ?? '';
  ruleForm.filter_pre_domain = row.filter_pre_domain ?? '';
  ruleForm.filter_domain = row.filter_domain ?? '';
  ruleForm.action = row.action;
  ruleForm.date_field = row.date_field ?? '';
  ruleForm.delay_minutes = row.delay_minutes ?? 0;
  ruleForm.run_as = row.run_as ?? 'caller';
  ruleForm.elevated_models = row.elevated_models ?? '';
  ruleForm.active = row.active;
  ruleModalOpen.value = true;
}

async function saveRule() {
  ruleError.value = null;
  const key = ruleForm.key.trim();
  if (!key) {
    ruleError.value = 'Rule key is required (e.g. my_app.notify_on_create).';
    return;
  }
  if (!ruleForm.model_name.trim()) {
    ruleError.value = 'Target model is required.';
    return;
  }
  if (!ruleForm.action.trim()) {
    ruleError.value = 'Server action is required.';
    return;
  }
  if (ruleForm.trigger === 'on_change_fields' && !ruleForm.trigger_field_names.trim()) {
    ruleError.value = 'Provide at least one comma-separated field name for on_change_fields.';
    return;
  }
  if (ruleForm.trigger === 'on_time' && !ruleForm.date_field.trim()) {
    ruleError.value = 'Date/datetime field name is required for on_time triggers.';
    return;
  }
  if (ruleForm.run_as === 'system' && !ruleForm.elevated_models.trim()) {
    ruleError.value = 'Provide a JSON array of elevated model names when Run As is system (e.g. ["x_log"]).';
    return;
  }

  ruleSaving.value = true;
  try {
    const values: Record<string, unknown> = {
      name: ruleForm.name.trim() || key,
      model_name: ruleForm.model_name.trim(),
      trigger: ruleForm.trigger,
      trigger_field_names: ruleForm.trigger === 'on_change_fields' ? ruleForm.trigger_field_names.trim() : false,
      filter_pre_domain: isWriteTrigger.value && ruleForm.filter_pre_domain.trim() ? ruleForm.filter_pre_domain.trim() : false,
      filter_domain: ruleForm.filter_domain.trim() ? ruleForm.filter_domain.trim() : false,
      action: ruleForm.action.trim(),
      date_field: ruleForm.trigger === 'on_time' ? ruleForm.date_field.trim() : false,
      delay_minutes: ruleForm.trigger === 'on_time' ? Number(ruleForm.delay_minutes) || 0 : 0,
      run_as: ruleForm.run_as,
      elevated_models: ruleForm.run_as === 'system' ? ruleForm.elevated_models.trim() : false,
      active: ruleForm.active,
    };

    if (ruleEditingId.value === null) {
      await api.post('/model/ir.automation/create', {
        values: { key, ...values },
      });
      toast.add({ title: 'Automated rule created', color: 'success', icon: 'i-lucide-check-circle' });
    } else {
      await api.post('/model/ir.automation/write', {
        ids: [ruleEditingId.value],
        values,
      });
      toast.add({ title: 'Automated rule updated', color: 'success', icon: 'i-lucide-check-circle' });
    }
    ruleModalOpen.value = false;
    await loadAll();
  } catch (err: unknown) {
    ruleError.value = err instanceof ApiError ? err.message : 'Unable to save automated rule.';
  } finally {
    ruleSaving.value = false;
  }
}

// -----------------
// 3. Server Actions (ir.actions.server)
// -----------------
const actionColumns: TableColumn<IrServerActionRecord>[] = [
  { accessorKey: 'name', header: 'Server Action' },
  { accessorKey: 'type', header: 'Type' },
  { accessorKey: 'model_name', header: 'Model' },
  { accessorKey: 'active', header: 'Active' },
  { id: 'actions', header: () => null },
];

const actionModalOpen = ref(false);
const actionEditingId = ref<number | null>(null);
const actionSaving = ref(false);
const actionError = ref<string | null>(null);

const actionForm = reactive({
  name: '',
  key: '',
  model_name: '',
  type: 'update_record' as ServerActionType,
  values_json: '',
  target_model: '',
  message: '',
  child_keys: '',
  code: '',
  method: '',
  args_json: '',
  transition: '',
  match_rule: '',
  webhook_destination: '',
  template_ref: '',
  report_ref: '',
  report_format: 'html' as 'html' | 'pdf',
  automation_only: false,
  active: true,
});

function openCreateAction() {
  actionEditingId.value = null;
  actionError.value = null;
  actionForm.name = '';
  actionForm.key = '';
  actionForm.model_name = modelOptions.value[0]?.value ?? '';
  actionForm.type = 'update_record';
  actionForm.values_json = '';
  actionForm.target_model = '';
  actionForm.message = '';
  actionForm.child_keys = '';
  actionForm.code = '';
  actionForm.method = '';
  actionForm.args_json = '';
  actionForm.transition = '';
  actionForm.match_rule = '';
  actionForm.webhook_destination = '';
  actionForm.template_ref = '';
  actionForm.report_ref = '';
  actionForm.report_format = 'html';
  actionForm.automation_only = false;
  actionForm.active = true;
  actionModalOpen.value = true;
}

function openEditAction(row: IrServerActionRecord) {
  actionEditingId.value = row.id;
  actionError.value = null;
  actionForm.name = row.name ?? '';
  actionForm.key = row.key;
  actionForm.model_name = row.model_name ?? '';
  actionForm.type = row.type;
  actionForm.values_json = row.values_json ?? '';
  actionForm.target_model = row.target_model ?? '';
  actionForm.message = row.message ?? '';
  actionForm.child_keys = row.child_keys ?? '';
  actionForm.code = row.code ?? '';
  actionForm.method = row.method ?? '';
  actionForm.args_json = row.args_json ?? '';
  actionForm.transition = row.transition ?? '';
  actionForm.match_rule = row.match_rule ?? '';
  actionForm.webhook_destination = row.webhook_destination ?? '';
  actionForm.template_ref = row.template_ref ?? '';
  actionForm.report_ref = row.report_ref ?? '';
  actionForm.report_format = row.report_format ?? 'html';
  actionForm.automation_only = Boolean(row.automation_only);
  actionForm.active = row.active;
  actionModalOpen.value = true;
}

async function saveAction() {
  actionError.value = null;
  const key = actionForm.key.trim();
  if (!key) {
    actionError.value = 'Server action key is required (e.g. my_app.mark_done).';
    return;
  }

  actionSaving.value = true;
  try {
    const values: Record<string, unknown> = {
      name: actionForm.name.trim() || key,
      model_name: actionForm.model_name.trim() || false,
      type: actionForm.type,
      values_json: ['update_record', 'create_record'].includes(actionForm.type) && actionForm.values_json.trim()
        ? actionForm.values_json.trim()
        : false,
      target_model: actionForm.type === 'create_record' && actionForm.target_model.trim()
        ? actionForm.target_model.trim()
        : false,
      message: actionForm.type === 'post_message' && actionForm.message.trim()
        ? actionForm.message.trim()
        : false,
      child_keys: actionForm.type === 'multi' && actionForm.child_keys.trim()
        ? actionForm.child_keys.trim()
        : false,
      code: actionForm.type === 'script' && actionForm.code.trim()
        ? actionForm.code.trim()
        : false,
      method: actionForm.type === 'call_method' && actionForm.method.trim()
        ? actionForm.method.trim()
        : false,
      args_json: actionForm.type === 'call_method' && actionForm.args_json.trim()
        ? actionForm.args_json.trim()
        : false,
      transition: actionForm.type === 'transition' && actionForm.transition.trim()
        ? actionForm.transition.trim()
        : false,
      match_rule: ['match', 'unmatch'].includes(actionForm.type) && actionForm.match_rule.trim()
        ? actionForm.match_rule.trim()
        : false,
      webhook_destination: actionForm.type === 'webhook' && actionForm.webhook_destination.trim()
        ? actionForm.webhook_destination.trim()
        : false,
      template_ref: ['send_mail', 'mail_template'].includes(actionForm.type) && actionForm.template_ref.trim()
        ? actionForm.template_ref.trim()
        : false,
      report_ref: actionForm.type === 'report' && actionForm.report_ref.trim()
        ? actionForm.report_ref.trim()
        : false,
      report_format: actionForm.type === 'report' ? actionForm.report_format : 'html',
      automation_only: actionForm.automation_only,
      active: actionForm.active,
    };

    if (actionEditingId.value === null) {
      await api.post('/model/ir.actions.server/create', {
        values: { key, ...values },
      });
      toast.add({ title: 'Server action created', color: 'success', icon: 'i-lucide-check-circle' });
    } else {
      await api.post('/model/ir.actions.server/write', {
        ids: [actionEditingId.value],
        values,
      });
      toast.add({ title: 'Server action updated', color: 'success', icon: 'i-lucide-check-circle' });
    }
    actionModalOpen.value = false;
    await loadAll();
  } catch (err: unknown) {
    actionError.value = err instanceof ApiError ? err.message : 'Unable to save server action.';
  } finally {
    actionSaving.value = false;
  }
}

// -----------------
// Shared Delete Confirmation
// -----------------
const deleteTarget = ref<{ model: 'ir.cron' | 'ir.automation' | 'ir.actions.server'; id: number; label: string } | null>(null);
const deleteLoading = ref(false);
const deleteError = ref<string | null>(null);

const deleteModalOpen = computed({
  get: () => deleteTarget.value !== null,
  set: (v: boolean) => {
    if (!v) {
      deleteTarget.value = null;
      deleteError.value = null;
    }
  },
});

async function confirmDelete() {
  if (!deleteTarget.value) return;
  deleteLoading.value = true;
  deleteError.value = null;
  try {
    await api.post(`/model/${deleteTarget.value.model}/unlink`, {
      ids: [deleteTarget.value.id],
    });
    toast.add({
      title: 'Deleted',
      description: `${deleteTarget.value.label} was removed.`,
      color: 'success',
      icon: 'i-lucide-check-circle',
    });
    deleteTarget.value = null;
    await loadAll();
  } catch (err: unknown) {
    deleteError.value = err instanceof ApiError ? err.message : 'Unable to delete record.';
  } finally {
    deleteLoading.value = false;
  }
}
</script>

<template>
  <div class="space-y-6">
    <div class="flex flex-wrap items-center justify-between gap-3">
      <div class="space-y-1">
        <div class="flex items-center gap-2">
          <UButton
            label="Models"
            to="/studio/models"
            icon="i-lucide-arrow-left"
            color="neutral"
            variant="ghost"
            size="sm"
          />
          <h1 class="text-2xl font-semibold tracking-tight">Studio Automation</h1>
        </div>
        <p class="text-sm text-muted">
          Manage scheduled actions, event &amp; time-based automation rules, and reusable server actions.
        </p>
      </div>
      <UButton
        label="Refresh"
        icon="i-lucide-refresh-cw"
        color="neutral"
        variant="outline"
        size="sm"
        :loading="loading"
        @click="loadAll()"
      />
    </div>

    <UAlert
      v-if="loadError"
      color="error"
      variant="subtle"
      icon="i-lucide-alert-circle"
      title="Unable to load automation configuration"
      :description="loadError"
    >
      <template #actions>
        <UButton label="Retry" color="error" variant="outline" size="xs" @click="loadAll()" />
      </template>
    </UAlert>

    <UTabs v-model="activeTab" :items="tabs" class="w-full">
      <!-- TAB 1: SCHEDULED ACTIONS -->
      <template #cron>
        <div class="pt-4 space-y-4">
          <UCard>
            <template #header>
              <div class="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 class="text-base font-semibold">Scheduled Actions (ir.cron)</h2>
                  <p class="text-xs text-muted">
                    Recurring jobs executed as their configured user. Use Run Now to trigger immediately without shifting the schedule.
                  </p>
                </div>
                <UButton
                  label="New Scheduled Action"
                  icon="i-lucide-plus"
                  size="sm"
                  @click="openCreateCron()"
                />
              </div>
            </template>

            <UEmpty
              v-if="!loading && crons.length === 0"
              icon="i-lucide-clock"
              title="No scheduled actions yet"
              description="Create a scheduled action to run a server action or time-based automation rules on a recurring interval."
            >
              <template #actions>
                <UButton label="New Scheduled Action" icon="i-lucide-plus" @click="openCreateCron()" />
              </template>
            </UEmpty>

            <div v-else class="overflow-x-auto">
              <UTable :data="crons" :columns="cronColumns" :loading="loading">
                <template #name-cell="{ row }">
                  <div class="min-w-44">
                    <div class="font-medium">{{ row.original.name || row.original.key }}</div>
                    <div class="text-xs text-muted font-mono">{{ row.original.key }}</div>
                  </div>
                </template>

                <template #action-cell="{ row }">
                  <div class="text-xs space-y-0.5">
                    <UBadge
                      v-if="row.original.builtin"
                      :label="row.original.builtin"
                      color="info"
                      variant="subtle"
                      size="xs"
                    />
                    <span v-else-if="row.original.action" class="font-mono">{{ row.original.action }}</span>
                    <span v-else class="text-muted">App handler</span>
                    <div class="text-muted">As: {{ userLabel(row.original.user_id) }}</div>
                  </div>
                </template>

                <template #interval_number-cell="{ row }">
                  <span class="text-sm whitespace-nowrap">
                    Every {{ row.original.interval_number }} {{ row.original.interval_type }}
                  </span>
                </template>

                <template #next_run-cell="{ row }">
                  <div class="text-xs space-y-0.5 whitespace-nowrap">
                    <div><span class="text-muted">Next:</span> {{ formatDateTime(row.original.next_run ?? row.original.nextcall) }}</div>
                    <div><span class="text-muted">Last:</span> {{ formatDateTime(row.original.last_run) }}</div>
                  </div>
                </template>

                <template #last_error-cell="{ row }">
                  <div v-if="row.original.last_error" class="max-w-xs space-y-1">
                    <UBadge label="Error" color="error" variant="subtle" icon="i-lucide-alert-triangle" size="xs" />
                    <p class="text-xs text-error line-clamp-2" :title="row.original.last_error">
                      {{ row.original.last_error }}
                    </p>
                  </div>
                  <UBadge
                    v-else-if="row.original.last_run"
                    label="OK"
                    color="success"
                    variant="subtle"
                    icon="i-lucide-check"
                    size="xs"
                  />
                  <UBadge v-else label="Idle" color="neutral" variant="subtle" size="xs" />
                </template>

                <template #active-cell="{ row }">
                  <USwitch
                    :model-value="row.original.active"
                    :disabled="togglingKey === `ir.cron:${row.original.id}`"
                    :aria-label="`Toggle ${row.original.name || row.original.key}`"
                    @update:model-value="(val: boolean) => toggleActive('ir.cron', row.original.id, val)"
                  />
                </template>

                <template #actions-cell="{ row }">
                  <div class="flex items-center justify-end gap-1">
                    <UButton
                      label="Run Now"
                      icon="i-lucide-play"
                      color="primary"
                      variant="soft"
                      size="xs"
                      :loading="runningCronId === row.original.id"
                      :disabled="!row.original.action && !row.original.builtin"
                      @click="runCronNow(row.original)"
                    />
                    <UButton
                      icon="i-lucide-pencil"
                      color="neutral"
                      variant="ghost"
                      size="xs"
                      :aria-label="`Edit ${row.original.name || row.original.key}`"
                      @click="openEditCron(row.original)"
                    />
                    <UButton
                      icon="i-lucide-trash-2"
                      color="error"
                      variant="ghost"
                      size="xs"
                      :aria-label="`Delete ${row.original.name || row.original.key}`"
                      @click="deleteTarget = { model: 'ir.cron', id: row.original.id, label: row.original.name || row.original.key }"
                    />
                  </div>
                </template>
              </UTable>
            </div>
          </UCard>
        </div>
      </template>

      <!-- TAB 2: AUTOMATED RULES -->
      <template #rules>
        <div class="pt-4 space-y-4">
          <UCard>
            <template #header>
              <div class="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 class="text-base font-semibold">Automated Rules (ir.automation)</h2>
                  <p class="text-xs text-muted">
                    Trigger server actions automatically on record creation, updates, field changes, deletion, or date fields.
                  </p>
                </div>
                <UButton
                  label="New Automated Rule"
                  icon="i-lucide-plus"
                  size="sm"
                  @click="openCreateRule()"
                />
              </div>
            </template>

            <UEmpty
              v-if="!loading && rules.length === 0"
              icon="i-lucide-zap"
              title="No automated rules yet"
              description="Define an automation rule to react to model lifecycle events or date-based schedules."
            >
              <template #actions>
                <UButton label="New Automated Rule" icon="i-lucide-plus" @click="openCreateRule()" />
              </template>
            </UEmpty>

            <div v-else class="overflow-x-auto">
              <UTable :data="rules" :columns="ruleColumns" :loading="loading">
                <template #name-cell="{ row }">
                  <div class="min-w-44">
                    <div class="font-medium">{{ row.original.name || row.original.key }}</div>
                    <div class="text-xs text-muted font-mono">{{ row.original.key }}</div>
                    <div
                      v-if="row.original.filter_domain"
                      class="text-xs text-muted font-mono truncate max-w-xs"
                      :title="row.original.filter_domain"
                    >
                      Filter: {{ row.original.filter_domain }}
                    </div>
                  </div>
                </template>

                <template #model_name-cell="{ row }">
                  <span class="font-mono text-xs">{{ row.original.model_name }}</span>
                </template>

                <template #trigger-cell="{ row }">
                  <div class="space-y-0.5">
                    <UBadge :label="triggerLabel(row.original.trigger)" color="primary" variant="subtle" size="xs" />
                    <div v-if="row.original.trigger === 'on_change_fields' && row.original.trigger_field_names" class="text-xs text-muted font-mono">
                      Fields: {{ row.original.trigger_field_names }}
                    </div>
                    <div v-if="row.original.trigger === 'on_time' && row.original.date_field" class="text-xs text-muted font-mono">
                      {{ row.original.date_field }} ({{ row.original.delay_minutes ?? 0 }}m)
                    </div>
                  </div>
                </template>

                <template #action-cell="{ row }">
                  <span class="font-mono text-xs">{{ row.original.action }}</span>
                </template>

                <template #run_as-cell="{ row }">
                  <UBadge
                    :label="row.original.run_as === 'system' ? 'Elevated (system)' : 'Caller'"
                    :color="row.original.run_as === 'system' ? 'warning' : 'neutral'"
                    variant="subtle"
                    size="xs"
                  />
                </template>

                <template #last_error-cell="{ row }">
                  <div v-if="row.original.last_error" class="max-w-xs space-y-1">
                    <UBadge label="Error" color="error" variant="subtle" icon="i-lucide-alert-triangle" size="xs" />
                    <p class="text-xs text-error line-clamp-2" :title="row.original.last_error">
                      {{ row.original.last_error }}
                    </p>
                  </div>
                  <div v-else-if="row.original.last_run" class="text-xs space-y-0.5 whitespace-nowrap">
                    <UBadge label="OK" color="success" variant="subtle" icon="i-lucide-check" size="xs" />
                    <div class="text-muted">{{ formatDateTime(row.original.last_run) }}</div>
                  </div>
                  <UBadge v-else label="Event-driven" color="neutral" variant="subtle" size="xs" />
                </template>

                <template #active-cell="{ row }">
                  <USwitch
                    :model-value="row.original.active"
                    :disabled="togglingKey === `ir.automation:${row.original.id}`"
                    :aria-label="`Toggle ${row.original.name || row.original.key}`"
                    @update:model-value="(val: boolean) => toggleActive('ir.automation', row.original.id, val)"
                  />
                </template>

                <template #actions-cell="{ row }">
                  <div class="flex items-center justify-end gap-1">
                    <UButton
                      icon="i-lucide-pencil"
                      color="neutral"
                      variant="ghost"
                      size="xs"
                      :aria-label="`Edit ${row.original.name || row.original.key}`"
                      @click="openEditRule(row.original)"
                    />
                    <UButton
                      icon="i-lucide-trash-2"
                      color="error"
                      variant="ghost"
                      size="xs"
                      :aria-label="`Delete ${row.original.name || row.original.key}`"
                      @click="deleteTarget = { model: 'ir.automation', id: row.original.id, label: row.original.name || row.original.key }"
                    />
                  </div>
                </template>
              </UTable>
            </div>
          </UCard>
        </div>
      </template>

      <!-- TAB 3: SERVER ACTIONS -->
      <template #actions>
        <div class="pt-4 space-y-4">
          <UCard>
            <template #header>
              <div class="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 class="text-base font-semibold">Server Actions (ir.actions.server)</h2>
                  <p class="text-xs text-muted">
                    Reusable operations invoked by scheduled actions, automated rules, or form buttons.
                  </p>
                </div>
                <UButton
                  label="New Server Action"
                  icon="i-lucide-plus"
                  size="sm"
                  @click="openCreateAction()"
                />
              </div>
            </template>

            <UEmpty
              v-if="!loading && serverActions.length === 0"
              icon="i-lucide-terminal"
              title="No server actions yet"
              description="Create a server action to update or create records, post chatter messages, send webhooks, run scripts, or trigger transitions."
            >
              <template #actions>
                <UButton label="New Server Action" icon="i-lucide-plus" @click="openCreateAction()" />
              </template>
            </UEmpty>

            <div v-else class="overflow-x-auto">
              <UTable :data="serverActions" :columns="actionColumns" :loading="loading">
                <template #name-cell="{ row }">
                  <div class="min-w-44">
                    <div class="font-medium">{{ row.original.name || row.original.key }}</div>
                    <div class="text-xs text-muted font-mono">{{ row.original.key }}</div>
                  </div>
                </template>

                <template #type-cell="{ row }">
                  <div class="flex items-center gap-1.5 flex-wrap">
                    <UBadge :label="row.original.type" color="neutral" variant="subtle" size="xs" />
                    <UBadge v-if="row.original.automation_only" label="Automation only" color="warning" variant="subtle" size="xs" />
                  </div>
                </template>

                <template #model_name-cell="{ row }">
                  <span class="font-mono text-xs">{{ row.original.model_name || '—' }}</span>
                </template>

                <template #active-cell="{ row }">
                  <USwitch
                    :model-value="row.original.active"
                    :disabled="togglingKey === `ir.actions.server:${row.original.id}`"
                    :aria-label="`Toggle ${row.original.name || row.original.key}`"
                    @update:model-value="(val: boolean) => toggleActive('ir.actions.server', row.original.id, val)"
                  />
                </template>

                <template #actions-cell="{ row }">
                  <div class="flex items-center justify-end gap-1">
                    <UButton
                      icon="i-lucide-pencil"
                      color="neutral"
                      variant="ghost"
                      size="xs"
                      :aria-label="`Edit ${row.original.name || row.original.key}`"
                      @click="openEditAction(row.original)"
                    />
                    <UButton
                      icon="i-lucide-trash-2"
                      color="error"
                      variant="ghost"
                      size="xs"
                      :aria-label="`Delete ${row.original.name || row.original.key}`"
                      @click="deleteTarget = { model: 'ir.actions.server', id: row.original.id, label: row.original.name || row.original.key }"
                    />
                  </div>
                </template>
              </UTable>
            </div>
          </UCard>
        </div>
      </template>
    </UTabs>

    <!-- MODAL: CREATE / EDIT SCHEDULED ACTION -->
    <UModal v-model:open="cronModalOpen" :title="cronEditingId === null ? 'New Scheduled Action' : 'Edit Scheduled Action'">
      <template #body>
        <div class="space-y-4">
          <UAlert v-if="cronError" color="error" variant="subtle" icon="i-lucide-alert-circle" :title="cronError" />

          <div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <UFormField label="Name" required>
              <UInput v-model="cronForm.name" placeholder="Nightly cleanup" class="w-full" />
            </UFormField>
            <UFormField label="Key" required help="Immutable unique identifier (lowercase, dots/underscores)">
              <UInput v-model="cronForm.key" placeholder="my_app.nightly_cleanup" :disabled="cronEditingId !== null" class="w-full font-mono" />
            </UFormField>
          </div>

          <div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <UFormField label="Interval" required>
              <UInput v-model.number="cronForm.interval_number" type="number" min="1" class="w-full" />
            </UFormField>
            <UFormField label="Unit" required>
              <USelect v-model="cronForm.interval_type" :items="[...INTERVAL_TYPES]" value-key="value" class="w-full" />
            </UFormField>
          </div>

          <UFormField label="Job Type">
            <div class="flex items-center gap-4">
              <label class="flex items-center gap-2 text-sm cursor-pointer">
                <input v-model="cronForm.targetMode" type="radio" value="action" />
                <span>Server Action</span>
              </label>
              <label class="flex items-center gap-2 text-sm cursor-pointer">
                <input v-model="cronForm.targetMode" type="radio" value="builtin" />
                <span>Built-in (automation.on_time)</span>
              </label>
            </div>
          </UFormField>

          <UFormField v-if="cronForm.targetMode === 'action'" label="Server Action" required>
            <USelect
              v-if="actionOptions.length > 0"
              v-model="cronForm.action"
              :items="actionOptions"
              value-key="value"
              placeholder="Select a server action"
              class="w-full"
            />
            <UInput v-else v-model="cronForm.action" placeholder="server.action_key" class="w-full font-mono" />
          </UFormField>

          <div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <UFormField label="Run As User" required>
              <USelect v-model="cronForm.user_id" :items="userOptions" value-key="value" placeholder="Select user" class="w-full" />
            </UFormField>
            <UFormField label="Next Execution (optional)">
              <UInput v-model="cronForm.nextcall" type="datetime-local" class="w-full" />
            </UFormField>
          </div>

          <UCheckbox v-model="cronForm.active" label="Active" />
        </div>
      </template>
      <template #footer>
        <div class="flex justify-end gap-2 w-full">
          <UButton label="Cancel" color="neutral" variant="ghost" @click="cronModalOpen = false" />
          <UButton :label="cronEditingId === null ? 'Create' : 'Save Changes'" :loading="cronSaving" @click="saveCron()" />
        </div>
      </template>
    </UModal>

    <!-- MODAL: CREATE / EDIT AUTOMATED RULE -->
    <UModal v-model:open="ruleModalOpen" :title="ruleEditingId === null ? 'New Automated Rule' : 'Edit Automated Rule'">
      <template #body>
        <div class="space-y-4">
          <UAlert v-if="ruleError" color="error" variant="subtle" icon="i-lucide-alert-circle" :title="ruleError" />

          <div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <UFormField label="Name" required>
              <UInput v-model="ruleForm.name" placeholder="Notify on approval" class="w-full" />
            </UFormField>
            <UFormField label="Key" required help="Immutable unique identifier">
              <UInput v-model="ruleForm.key" placeholder="my_app.notify_approval" :disabled="ruleEditingId !== null" class="w-full font-mono" />
            </UFormField>
          </div>

          <div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <UFormField label="Model" required>
              <USelect v-model="ruleForm.model_name" :items="modelOptions" value-key="value" placeholder="Select model" class="w-full" />
            </UFormField>
            <UFormField label="Trigger" required>
              <USelect v-model="ruleForm.trigger" :items="[...TRIGGER_OPTIONS]" value-key="value" class="w-full" />
            </UFormField>
          </div>

          <UFormField v-if="ruleForm.trigger === 'on_change_fields'" label="Watched Fields" required help="Comma-separated field names">
            <UInput v-model="ruleForm.trigger_field_names" placeholder="state, amount" class="w-full font-mono" />
          </UFormField>

          <div v-if="ruleForm.trigger === 'on_time'" class="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <UFormField label="Date / Datetime Field" required>
              <UInput v-model="ruleForm.date_field" placeholder="due_date" class="w-full font-mono" />
            </UFormField>
            <UFormField label="Delay (minutes)" help="Negative fires before the date">
              <UInput v-model.number="ruleForm.delay_minutes" type="number" class="w-full" />
            </UFormField>
          </div>

          <UFormField v-if="isWriteTrigger" label="Pre-update Filter Domain (JSON, optional)">
            <UTextarea v-model="ruleForm.filter_pre_domain" placeholder='[["state", "=", "draft"]]' :rows="2" class="w-full font-mono" />
          </UFormField>

          <UFormField label="Filter Domain (JSON, optional)">
            <UTextarea v-model="ruleForm.filter_domain" placeholder='[["state", "=", "posted"]]' :rows="2" class="w-full font-mono" />
          </UFormField>

          <div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <UFormField label="Server Action" required>
              <USelect
                v-if="actionOptions.length > 0"
                v-model="ruleForm.action"
                :items="actionOptions"
                value-key="value"
                placeholder="Select server action"
                class="w-full"
              />
              <UInput v-else v-model="ruleForm.action" placeholder="server.action_key" class="w-full font-mono" />
            </UFormField>
            <UFormField label="Run As">
              <USelect v-model="ruleForm.run_as" :items="[...RUN_AS_OPTIONS]" value-key="value" class="w-full" />
            </UFormField>
          </div>

          <UFormField v-if="ruleForm.run_as === 'system'" label="Elevated Models (JSON array)" required help="Models the action may access past caller ACL (protected models are refused)">
            <UTextarea v-model="ruleForm.elevated_models" placeholder='["x_audit_note"]' :rows="2" class="w-full font-mono" />
          </UFormField>

          <UCheckbox v-model="ruleForm.active" label="Active" />
        </div>
      </template>
      <template #footer>
        <div class="flex justify-end gap-2 w-full">
          <UButton label="Cancel" color="neutral" variant="ghost" @click="ruleModalOpen = false" />
          <UButton :label="ruleEditingId === null ? 'Create' : 'Save Changes'" :loading="ruleSaving" @click="saveRule()" />
        </div>
      </template>
    </UModal>

    <!-- MODAL: CREATE / EDIT SERVER ACTION -->
    <UModal v-model:open="actionModalOpen" :title="actionEditingId === null ? 'New Server Action' : 'Edit Server Action'">
      <template #body>
        <div class="space-y-4">
          <UAlert v-if="actionError" color="error" variant="subtle" icon="i-lucide-alert-circle" :title="actionError" />

          <div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <UFormField label="Name" required>
              <UInput v-model="actionForm.name" placeholder="Mark done" class="w-full" />
            </UFormField>
            <UFormField label="Key" required help="Immutable unique identifier">
              <UInput v-model="actionForm.key" placeholder="my_app.mark_done" :disabled="actionEditingId !== null" class="w-full font-mono" />
            </UFormField>
          </div>

          <div class="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <UFormField label="Action Type" required>
              <USelect v-model="actionForm.type" :items="[...SERVER_ACTION_TYPES]" value-key="value" class="w-full" />
            </UFormField>
            <UFormField label="Model">
              <USelect v-model="actionForm.model_name" :items="modelOptions" value-key="value" placeholder="Select model (optional)" class="w-full" />
            </UFormField>
          </div>

          <UFormField v-if="actionForm.type === 'create_record'" label="Target Model (optional)" help="Defaults to Model above">
            <USelect v-model="actionForm.target_model" :items="modelOptions" value-key="value" placeholder="Same as Model" class="w-full" />
          </UFormField>

          <UFormField v-if="['update_record', 'create_record'].includes(actionForm.type)" label="Field Values (JSON: field -> NX-Expr)">
            <UTextarea v-model="actionForm.values_json" placeholder='{"state": "\u0027done\u0027"}' :rows="3" class="w-full font-mono" />
          </UFormField>

          <UFormField v-if="actionForm.type === 'post_message'" label="Message (NX-Expr)">
            <UTextarea v-model="actionForm.message" placeholder="'Record processed: ' + name" :rows="2" class="w-full font-mono" />
          </UFormField>

          <UFormField v-if="actionForm.type === 'multi'" label="Child Action Keys (comma-separated)">
            <UInput v-model="actionForm.child_keys" placeholder="my_app.step_one, my_app.step_two" class="w-full font-mono" />
          </UFormField>

          <UFormField v-if="actionForm.type === 'script'" label="Sandboxed JavaScript Code">
            <UTextarea v-model="actionForm.code" placeholder="// records = { model, ids }" :rows="4" class="w-full font-mono" />
          </UFormField>

          <div v-if="actionForm.type === 'call_method'" class="space-y-3">
            <UFormField label="Method Name" required>
              <UInput v-model="actionForm.method" placeholder="action_confirm" class="w-full font-mono" />
            </UFormField>
            <UFormField label="Arguments (JSON list of NX-Expr, optional)">
              <UTextarea v-model="actionForm.args_json" placeholder="[]" :rows="2" class="w-full font-mono" />
            </UFormField>
          </div>

          <UFormField v-if="actionForm.type === 'transition'" label="Transition Key">
            <UInput v-model="actionForm.transition" placeholder="my_app.confirm" class="w-full font-mono" />
          </UFormField>

          <UFormField v-if="['match', 'unmatch'].includes(actionForm.type)" label="Match Rule Key">
            <UInput v-model="actionForm.match_rule" placeholder="my_app.match_rule" class="w-full font-mono" />
          </UFormField>

          <UFormField v-if="actionForm.type === 'webhook'" label="Webhook Destination Code">
            <UInput v-model="actionForm.webhook_destination" placeholder="erp_sync" class="w-full font-mono" />
          </UFormField>

          <UFormField v-if="['send_mail', 'mail_template'].includes(actionForm.type)" label="Email Template (xmlId or ID)">
            <UInput v-model="actionForm.template_ref" placeholder="base.mail_template_notify" class="w-full font-mono" />
          </UFormField>

          <div v-if="actionForm.type === 'report'" class="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <UFormField label="Report Ref (xmlId or ID)">
              <UInput v-model="actionForm.report_ref" placeholder="my_app.report_summary" class="w-full font-mono" />
            </UFormField>
            <UFormField label="Format">
              <USelect v-model="actionForm.report_format" :items="[...REPORT_FORMATS]" value-key="value" class="w-full" />
            </UFormField>
          </div>

          <div class="flex flex-wrap items-center gap-6">
            <UCheckbox v-model="actionForm.active" label="Active" />
            <UCheckbox v-model="actionForm.automation_only" label="Automation only (block direct button/API calls)" />
          </div>
        </div>
      </template>
      <template #footer>
        <div class="flex justify-end gap-2 w-full">
          <UButton label="Cancel" color="neutral" variant="ghost" @click="actionModalOpen = false" />
          <UButton :label="actionEditingId === null ? 'Create' : 'Save Changes'" :loading="actionSaving" @click="saveAction()" />
        </div>
      </template>
    </UModal>

    <!-- MODAL: CONFIRM DELETE -->
    <UModal v-model:open="deleteModalOpen" title="Confirm Deletion">
      <template #body>
        <div class="space-y-3">
          <UAlert v-if="deleteError" color="error" variant="subtle" icon="i-lucide-alert-circle" :title="deleteError" />
          <p class="text-sm">
            Are you sure you want to permanently delete
            <span class="font-semibold">{{ deleteTarget?.label }}</span>?
            This action cannot be undone.
          </p>
        </div>
      </template>
      <template #footer>
        <div class="flex justify-end gap-2 w-full">
          <UButton label="Cancel" color="neutral" variant="ghost" @click="deleteModalOpen = false" />
          <UButton label="Delete" color="error" :loading="deleteLoading" @click="confirmDelete()" />
        </div>
      </template>
    </UModal>
  </div>
</template>
