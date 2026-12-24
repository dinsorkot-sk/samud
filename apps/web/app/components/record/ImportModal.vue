<script setup lang="ts">
import type { FieldMeta } from '~/components/record/FieldInput.vue';
import { SKIP_COLUMN, decodeCsv, suggestMapping, transferErrorText } from '~/utils/importFile';

interface Preview {
  headers: string[];
  sampleRows: Array<Array<string | number | boolean | null>>;
  totalRows: number;
  suggestedMapping: Record<string, string>;
  fields: Array<{ name: string; string: string; required: boolean }>;
  matchFields: string[];
  tellingFields: string[];
}
interface ImportResult {
  ok: boolean;
  created: number;
  updated: number;
  skipped: number;
  errors: Array<{ row?: number; field?: string | null; message: string }>;
  duplicates: Array<{ row: number; value: string; id: number | null }>;
  duplicateCount: number;
}
interface Batch { id: number; fileName: string | null; createdAt: string; created: number; updated: number; undone: boolean; own: boolean }
interface Blocker { reason: 'edited' | 'used' | 'restricted'; name: string | null; usedBy?: string; usedByLabel?: string }

const props = defineProps<{ open: boolean; modelName: string; fieldsMeta: Record<string, FieldMeta> }>();
/** changed: records were created, updated or deleted */
const emit = defineEmits<{ (e: 'update:open', value: boolean): void; (e: 'changed'): void }>();

const api = useApi();
const toast = useToast();
const { t, locale } = useI18n();
const { metaLabel } = useMetaLabel();
const { formatDate } = useFormatters();

const NO_MATCH = '';
const file = ref<{ name: string; content: { csv: string } | { xlsx: string } } | null>(null);
const preview = ref<Preview | null>(null);
const mapping = ref<Record<string, string>>({});
const matchField = ref(NO_MATCH);
/** The user picked the match field, or none; changing a column must not undo that. */
const matchChosen = ref(false);
const onDuplicate = ref<'skip' | 'import'>('skip');
/** Result of the last check; any change of the file, the columns or the choices clears it. */
const checked = ref<ImportResult | null>(null);
const problem = ref<string | null>(null);
const reading = ref(false);
const working = ref<'check' | 'import' | null>(null);
const dragging = ref(false);
const batches = ref<Batch[]>([]);
const asking = ref<number | null>(null);
const undoing = ref(false);
const blocked = ref<{ id: number; reasons: string[] } | null>(null);
const picker = useTemplateRef<HTMLInputElement>('picker');
// answers that arrive after the window was closed or another file was chosen are ignored
let turn = 0;

const isOpen = computed({ get: () => props.open, set: (value: boolean) => emit('update:open', value) });
const failure = (err: unknown, fallback: string): string =>
  err instanceof Error && err.message ? transferErrorText(err.message, locale.value) : fallback;

const fieldLabel = (path: string): string => {
  if (path === 'id') return t('transfer.externalId');
  const [root = '', ...rest] = path.split('/');
  const label = props.fieldsMeta[root]?.string || metaLabel(preview.value?.fields.find((f) => f.name === root)?.string ?? root);
  return [label, ...rest].join(' / ');
};
const targets = computed(() => {
  const names = ['id', ...(preview.value?.fields ?? []).map((f) => f.name)];
  // columns of an exported file can point inside a field ("lines/name")
  for (const target of Object.values(mapping.value)) if (target !== SKIP_COLUMN && !names.includes(target)) names.push(target);
  const required = new Set((preview.value?.fields ?? []).filter((f) => f.required).map((f) => f.name));
  return names.map((name) => ({ value: name, label: `${fieldLabel(name)}${required.has(name) ? ' *' : ''}` }));
});
const mapped = computed(() => Object.values(mapping.value).filter((target) => target !== SKIP_COLUMN));
const mappingProblem = computed(() => {
  if (!preview.value) return null;
  if (!preview.value.totalRows) return t('transfer.noRows');
  if (!mapped.value.length) return t('transfer.noColumn');
  const twice = [...new Set(mapped.value.filter((target, i) => mapped.value.indexOf(target) !== i))];
  return twice.length ? t('transfer.sameField', { fields: twice.map(fieldLabel).join(', ') }) : null;
});
const matchOptions = computed(() => (preview.value?.matchFields ?? []).filter((name) => mapped.value.includes(name)));
const canRun = computed(() => !!file.value && !!preview.value && !mappingProblem.value && !reading.value && !working.value);
const nothingToImport = computed(() => !!checked.value?.ok && checked.value.created + checked.value.updated === 0);

const verdict = computed(() => {
  const result = checked.value;
  if (!result) return null;
  const counts = t('transfer.counts', { created: result.created, updated: result.updated, skipped: result.skipped });
  if (!result.ok) return { color: 'error' as const, icon: 'i-lucide-circle-x', title: t('transfer.checkErrors', { count: result.errors.length }), text: t('transfer.nothingSaved') };
  if (nothingToImport.value) return { color: 'warning' as const, icon: 'i-lucide-copy', title: t('transfer.checkNothing'), text: counts };
  const text = `${counts}. ${t('transfer.pressImport')}`;
  return result.duplicateCount
    ? { color: 'warning' as const, icon: 'i-lucide-copy', title: t('transfer.checkDuplicates', { count: result.duplicateCount }), text }
    : { color: 'success' as const, icon: 'i-lucide-circle-check', title: t('transfer.checkOk'), text };
});
const problems = computed(() => {
  const result = checked.value;
  if (!result) return [];
  const row = (n?: number) => n ? `${t('transfer.row', { row: n })}: ` : '';
  if (!result.ok) return result.errors.map((e) => `${row(e.row)}${e.field ? `${fieldLabel(e.field)}: ` : ''}${transferErrorText(e.message, locale.value)}`);
  const lines = result.duplicates.map((d) => row(d.row) + t(d.id === null ? 'transfer.dupInFile' : 'transfer.dupExisting', { value: d.value }));
  const rest = result.duplicateCount - result.duplicates.length;
  return rest > 0 ? [...lines, t('transfer.moreRows', { count: rest })] : lines;
});

function clearFile(): void {
  turn++;
  file.value = null;
  preview.value = null;
  mapping.value = {};
  checked.value = null;
  problem.value = null;
  reading.value = false;
}

watch(() => [props.open, props.modelName] as const, ([open]) => {
  clearFile();
  batches.value = [];
  asking.value = null;
  blocked.value = null;
  if (open) void loadBatches();
});

watch(mapping, () => {
  checked.value = null;
  const gone = matchField.value !== NO_MATCH && !matchOptions.value.includes(matchField.value);
  if (gone) matchChosen.value = false;
  if (!matchChosen.value) matchField.value = matchOptions.value.find((name) => preview.value?.tellingFields.includes(name)) ?? NO_MATCH;
}, { deep: true });

/** A new choice about duplicates changes the answer of a check that was already shown, so check again. */
function choiceChanged(): void {
  if (!checked.value) return;
  checked.value = null;
  if (canRun.value) void run(true);
}

function asBase64(blob: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1] ?? '');
    reader.onerror = () => reject(new Error(t('transfer.readFailed')));
    reader.readAsDataURL(blob);
  });
}

async function take(chosen: File | null | undefined): Promise<void> {
  if (!chosen || working.value) return;
  clearFile();
  blocked.value = null;
  const mine = turn;
  const kind = /\.(csv|xlsx)$/i.exec(chosen.name)?.[1]?.toLowerCase();
  if (!kind) {
    problem.value = t('transfer.wrongType');
    return;
  }
  reading.value = true;
  try {
    const content = kind === 'csv' ? { csv: decodeCsv(await chosen.arrayBuffer()) } : { xlsx: await asBase64(chosen) };
    const answer = await api.post<Preview>(`/model/${props.modelName}/import/preview`, content);
    if (mine !== turn) return;
    file.value = { name: chosen.name, content };
    preview.value = answer;
    onDuplicate.value = 'skip';
    matchField.value = NO_MATCH;
    matchChosen.value = false;
    mapping.value = suggestMapping(answer.headers, answer.suggestedMapping, answer.fields.map((f) => ({ name: f.name, label: fieldLabel(f.name) })));
  } catch (err: unknown) {
    if (mine === turn) problem.value = failure(err, t('transfer.readFailed'));
  } finally {
    if (mine === turn) reading.value = false;
  }
}

function onPick(event: Event): void {
  const input = event.target as HTMLInputElement;
  void take(input.files?.[0]);
  // choosing the same file again, after fixing it, must count as a change
  input.value = '';
}

function onDrop(event: DragEvent): void {
  dragging.value = false;
  void take(event.dataTransfer?.files[0]);
}

async function run(dryRun: boolean): Promise<ImportResult | null> {
  if (!file.value || !canRun.value) return null;
  const mine = turn;
  working.value = dryRun ? 'check' : 'import';
  problem.value = null;
  try {
    const result = await api.post<ImportResult>(`/model/${props.modelName}/import`, {
      ...file.value.content, dryRun, fileName: file.value.name.slice(-255), columnMap: { ...mapping.value },
      ...(matchField.value ? { duplicateField: matchField.value, onDuplicate: onDuplicate.value } : {}),
    });
    if (mine === turn) checked.value = result;
    return result;
  } catch (err: unknown) {
    if (mine === turn) problem.value = failure(err, t('transfer.failed'));
    return null;
  } finally {
    working.value = null;
  }
}

/** Without a check of exactly this file and these choices, check first and stop when there is something to look at. */
async function submit(): Promise<void> {
  if (!checked.value) {
    const result = await run(true);
    if (!result?.ok || result.duplicateCount || nothingToImport.value || !props.open) return;
  }
  const result = await run(false);
  if (!result?.ok) return;
  toast.add({
    title: t('transfer.done'),
    description: `${t('transfer.counts', { created: result.created, updated: result.updated, skipped: result.skipped })}. ${result.created ? t('transfer.doneUndo') : ''}`,
    color: 'success',
  });
  emit('changed');
  emit('update:open', false);
}

async function loadBatches(): Promise<void> {
  const model = props.modelName;
  try {
    const { imports } = await api.post<{ imports: Batch[] }>(`/model/${model}/imports/list`, {});
    if (model === props.modelName) batches.value = imports;
  } catch {
    // the list is an extra: importing works without it
    batches.value = [];
  }
}

const PLACES: Record<string, Parameters<typeof t>[0]> = { attachment: 'transfer.attachment', 'mail.message': 'transfer.comment', 'mail.activity': 'transfer.activity' };

function reasonText(blocker: Blocker): string {
  const name = blocker.name ?? t('transfer.aRecord');
  if (blocker.reason === 'edited') return t('transfer.blockedEdited', { name });
  if (blocker.reason === 'restricted') return t('transfer.blockedRestricted');
  const place = PLACES[blocker.usedBy ?? ''];
  return t('transfer.blockedUsed', { name, by: place ? t(place) : blocker.usedByLabel ? metaLabel(blocker.usedByLabel) : t('transfer.hiddenPlace') });
}

async function undo(batch: Batch): Promise<void> {
  undoing.value = true;
  blocked.value = null;
  problem.value = null;
  try {
    const answer = await api.post<{ ok: boolean; removed: number; blockers: Blocker[] }>(`/model/${props.modelName}/imports/${batch.id}/undo`, {});
    if (answer.ok) {
      toast.add({ title: t('transfer.undoDone', { count: answer.removed }), color: 'success' });
      emit('changed');
      await loadBatches();
    } else {
      blocked.value = { id: batch.id, reasons: [...new Set(answer.blockers.map(reasonText))] };
    }
  } catch (err: unknown) {
    problem.value = failure(err, t('transfer.undoFailed'));
  } finally {
    asking.value = null;
    undoing.value = false;
  }
}

const samples = (column: number): string =>
  (preview.value?.sampleRows ?? []).map((row) => row[column]).filter((v) => v !== null && v !== undefined && v !== '').slice(0, 3).join(', ');
</script>

<template>
  <UModal
    v-model:open="isOpen"
    :title="t('transfer.importTitle')"
    :description="t('transfer.importDesc')"
    :dismissible="!working && !undoing"
    :close="!working && !undoing"
    :ui="{ content: 'sm:max-w-2xl' }"
  >
    <template #body>
      <div class="flex flex-col gap-4" @dragover.prevent="dragging = true" @dragleave.self="dragging = false" @drop.prevent="onDrop">
        <input ref="picker" type="file" accept=".xlsx,.csv" class="sr-only" tabindex="-1" aria-hidden="true" @change="onPick">

        <button
          v-if="!file"
          type="button"
          class="flex w-full flex-col items-center gap-2 rounded-lg border-2 border-dashed px-4 py-8 text-center transition-colors focus-visible:outline-2 focus-visible:outline-primary"
          :class="dragging ? 'border-primary bg-primary/5' : 'border-accented hover:bg-elevated/50'"
          :disabled="reading"
          data-testid="import-drop"
          @click="picker?.click()"
          @dragleave="dragging = false"
        >
          <UIcon :name="reading ? 'i-lucide-loader-circle' : 'i-lucide-file-spreadsheet'" class="size-8 text-primary" :class="{ 'animate-spin': reading }" />
          <span class="text-sm font-medium">{{ reading ? t('transfer.reading') : t('transfer.dropHere') }}</span>
          <span class="text-xs text-muted">{{ t('transfer.dropHint') }}</span>
        </button>

        <div
          v-else
          class="flex items-center gap-3 rounded-lg border px-3 py-2"
          :class="dragging ? 'border-primary bg-primary/5' : 'border-default'"
        >
          <UIcon name="i-lucide-file-spreadsheet" class="size-5 shrink-0 text-primary" />
          <div class="min-w-0 flex-1">
            <p class="truncate text-sm font-medium">{{ file.name }}</p>
            <p class="text-xs text-muted">{{ t('transfer.rowsFound', { count: preview?.totalRows ?? 0 }) }}</p>
          </div>
          <UButton :label="t('transfer.changeFile')" size="sm" color="neutral" variant="outline" :disabled="!!working" @click="picker?.click()" />
        </div>

        <template v-if="preview && file">
          <section class="flex flex-col gap-2">
            <h3 class="text-sm font-medium">{{ t('transfer.mapTitle') }}</h3>
            <ul class="max-h-64 divide-y divide-default overflow-y-auto rounded-md border border-default">
              <li v-for="(header, idx) in preview.headers" :key="`${header}-${idx}`" class="grid items-center gap-x-3 gap-y-1 px-3 py-2 sm:grid-cols-2">
                <div class="min-w-0">
                  <p class="truncate text-sm">{{ header }}</p>
                  <p v-if="samples(idx)" class="truncate text-xs text-muted">{{ t('transfer.example', { values: samples(idx) }) }}</p>
                </div>
                <select
                  v-model="mapping[header]"
                  :aria-label="t('transfer.mapFor', { column: header })"
                  :disabled="!!working"
                  class="w-full rounded-md border border-default bg-default px-2 py-1.5 text-sm"
                  :class="{ 'text-muted': mapping[header] === SKIP_COLUMN }"
                >
                  <option :value="SKIP_COLUMN">{{ t('transfer.skipColumn') }}</option>
                  <option v-for="target in targets" :key="target.value" :value="target.value">{{ target.label }}</option>
                </select>
              </li>
            </ul>
          </section>

          <div v-if="matchOptions.length" class="grid gap-3 sm:grid-cols-2">
            <UFormField :label="t('transfer.matchBy')">
              <select v-model="matchField" :disabled="!!working" class="w-full rounded-md border border-default bg-default px-2 py-1.5 text-sm" data-testid="import-match" @change="matchChosen = true; choiceChanged()">
                <option v-for="name in matchOptions" :key="name" :value="name">{{ fieldLabel(name) }}</option>
                <option :value="NO_MATCH">{{ t('transfer.matchNone') }}</option>
              </select>
            </UFormField>
            <UFormField v-if="matchField" :label="t('transfer.onDuplicate')">
              <select v-model="onDuplicate" :disabled="!!working" class="w-full rounded-md border border-default bg-default px-2 py-1.5 text-sm" data-testid="import-on-duplicate" @change="choiceChanged">
                <option value="skip">{{ t('transfer.skipDuplicates') }}</option>
                <option value="import">{{ t('transfer.importDuplicates') }}</option>
              </select>
            </UFormField>
          </div>

          <UAlert v-if="mappingProblem" color="warning" variant="subtle" icon="i-lucide-triangle-alert" :description="mappingProblem" />
          <div v-if="verdict" class="flex flex-col gap-2" role="status" data-testid="import-verdict">
            <UAlert :color="verdict.color" variant="subtle" :icon="verdict.icon" :title="verdict.title" :description="verdict.text" />
            <ul v-if="problems.length" class="max-h-40 space-y-1 overflow-y-auto text-sm" :class="checked?.ok ? 'text-muted' : 'text-error'">
              <li v-for="(line, idx) in problems" :key="idx" class="break-words">{{ line }}</li>
            </ul>
          </div>
        </template>

        <UAlert v-if="problem" color="error" variant="subtle" icon="i-lucide-circle-alert" :description="problem" />

        <section v-if="!file && batches.length" class="flex flex-col gap-2" data-testid="import-recent">
          <h3 class="text-sm font-medium">{{ t('transfer.recent') }}</h3>
          <ul class="divide-y divide-default rounded-md border border-default">
            <li v-for="batch in batches" :key="batch.id" class="flex flex-col gap-2 px-3 py-2">
              <div class="flex items-center gap-3">
                <div class="min-w-0 flex-1">
                  <p class="truncate text-sm">{{ batch.fileName ?? t('transfer.noFileName') }}</p>
                  <p class="text-xs text-muted">
                    {{ formatDate(batch.createdAt) }} · {{ t('transfer.recentCounts', { created: batch.created }) }}<template v-if="!batch.own"> · {{ t('transfer.byOther') }}</template>
                  </p>
                </div>
                <span v-if="batch.undone" class="text-xs text-muted">{{ t('transfer.undone') }}</span>
                <UButton
                  v-else-if="asking !== batch.id"
                  :label="t('transfer.undo')"
                  :aria-label="t('transfer.undoOf', { file: batch.fileName ?? t('transfer.noFileName') })"
                  icon="i-lucide-undo-2"
                  size="sm"
                  color="neutral"
                  variant="outline"
                  :disabled="undoing"
                  @click="asking = batch.id; blocked = null"
                />
              </div>
              <div v-if="asking === batch.id" class="flex flex-wrap items-center justify-end gap-2 rounded-md bg-elevated/50 p-2">
                <p class="min-w-48 flex-1 text-sm">
                  {{ t('transfer.undoAsk', { count: batch.created }) }}
                  <span v-if="batch.updated" class="block text-xs text-muted">{{ t('transfer.undoUpdated', { count: batch.updated }) }}</span>
                </p>
                <UButton :label="t('common.cancel')" size="sm" color="neutral" variant="ghost" :disabled="undoing" @click="asking = null" />
                <UButton :label="t('transfer.undoYes')" size="sm" color="error" :loading="undoing" @click="undo(batch)" />
              </div>
              <div v-if="blocked?.id === batch.id" class="text-sm text-error" role="alert">
                <p>{{ t('transfer.undoBlocked') }}</p>
                <ul class="list-disc pl-5"><li v-for="reason in blocked.reasons" :key="reason" class="break-words">{{ reason }}</li></ul>
              </div>
            </li>
          </ul>
        </section>
      </div>
    </template>

    <template #footer>
      <div class="flex w-full justify-end gap-2">
        <UButton :label="t('common.cancel')" color="neutral" variant="ghost" :disabled="!!working || undoing" @click="isOpen = false" />
        <template v-if="file">
          <UButton :label="t('transfer.check')" color="neutral" variant="outline" :loading="working === 'check'" :disabled="!canRun" @click="run(true)" />
          <UButton :label="t('transfer.import')" color="primary" :loading="working === 'import'" :disabled="!canRun || nothingToImport || checked?.ok === false" @click="submit" />
        </template>
      </div>
    </template>
  </UModal>
</template>
