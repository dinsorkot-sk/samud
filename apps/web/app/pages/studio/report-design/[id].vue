<script setup lang="ts">
import { ApiError } from '~/composables/useApi';
import {
  DESIGN_BANDS, findBlock, fromEditor, moveBlock, nextId, pieceHtml, placeBlock, placeColumn, removeBlock, shiftBlock, toEditor,
  type DesignAlign, type DesignBand, type DropTarget, type EditorBlock, type EditorDesign, type ReportDesign,
} from '~/utils/report-design';

definePageMeta({ layout: 'app', middleware: ['auth', 'admin', 'company-context'] });

interface Piece {
  key: string; label: string; html: string; text: string; textLabel: string | null;
  empty: boolean; canHide: boolean; required: boolean; repeatable: boolean;
}
interface Sample {
  name: string;
  record: { id: number; name: string } | null;
  current: ReportDesign | null;
  default: ReportDesign;
  pageLabel: string;
  pieces: Piece[];
  columns: { key: string; label: string; num: boolean }[];
  rows: string[][];
  rowCount: number;
  qr: string | null;
  css: string;
  fontCss: string;
}
interface Drag { x: number; y: number; pointer: number; label: string; key?: string; id?: number; column?: string; moving: boolean; cx: number; cy: number; frame: number }
interface Indicator { left: number; top: number; width: number; height: number }

const COLORS = ['#1d5fd1', '#18794e', '#b42318', '#8a4b08', '#1b2432'];
const MAX_LOGO = 64_000;
const MAX_HISTORY = 100;

const { t } = useI18n();
const api = useApi();
const auth = useAuthStore();
const config = useRuntimeConfig();
const { tenant } = useTenantResolver();
const toast = useToast();
const route = useRoute();
const reportId = Number(route.params.id);

useSeoMeta({ title: () => `${t('reportDesign.title')} — SAMUD ERP` });

const sample = ref<Sample | null>(null);
const design = ref<EditorDesign | null>(null);
const savedJson = ref<string | null>(null);
const loadError = ref<string | null>(null);
const history = ref<string[]>([]);
/** a block id, a column key, or nothing */
const selected = ref<{ block: number } | { column: string } | null>(null);
const records = ref<{ id: number; display_name?: string }[]>([]);
const recordId = ref<number | undefined>(undefined);
const saving = ref(false);
const previewing = ref(false);
const previewUrl = ref<string | null>(null);
const confirmOld = ref(false);
const desk = ref<HTMLElement | null>(null);
const fileInput = ref<HTMLInputElement | null>(null);
const zoom = ref(1);

const message = (err: unknown) => (err instanceof ApiError ? err.message : t('reportDesign.failed'));
const pieces = computed(() => new Map((sample.value?.pieces ?? []).map((piece) => [piece.key, piece])));
const columns = computed(() => new Map((sample.value?.columns ?? []).map((column, index) => [column.key, { ...column, index }])));
const json = computed(() => (design.value ? JSON.stringify(fromEditor(design.value)) : null));
const active = computed(() => savedJson.value !== null);
const dirty = computed(() => json.value !== (savedJson.value ?? startJson.value));
const startJson = ref<string | null>(null);
const status = computed(() => {
  if (dirty.value) return t('reportDesign.statusDirty');
  return active.value ? t('reportDesign.statusActive') : t('reportDesign.statusOld');
});
const block = computed(() => (design.value && selected.value && 'block' in selected.value ? findBlock(design.value, selected.value.block)?.block ?? null : null));
const column = computed(() => {
  const key = selected.value && 'column' in selected.value ? selected.value.column : null;
  return design.value?.columns.find((item) => item.key === key) ?? null;
});
const usedPieces = computed(() => new Set(design.value ? DESIGN_BANDS.flatMap((band) => design.value!.bands[band].flat().map((item) => item.key)) : []));
const freeColumns = computed(() => (sample.value?.columns ?? []).filter((item) => !design.value?.columns.some((used) => used.key === item.key)));
const recordOptions = computed(() => {
  const list = records.value.map((record) => ({ value: record.id, label: record.display_name || `#${record.id}` }));
  const current = sample.value?.record;
  return current && !list.some((item) => item.value === current.id) ? [{ value: current.id, label: current.name }, ...list] : list;
});
/** Everything here was validated by the engine: a hex color and base64 images. */
const sheetVars = computed(() => ({
  '--rd-c': design.value?.color,
  '--rd-logo': design.value?.logo ? `url(${design.value.logo})` : 'none',
  '--rd-qr': sample.value?.qr ? `url(${sample.value.qr})` : 'none',
}));

useHead({ style: computed(() => (sample.value ? [{ key: 'report-design', innerHTML: sample.value.fontCss + sample.value.css }] : [])) });

function pieceLabel(key: string): string {
  if (key === 'logo') return t('reportDesign.pieceLogo');
  if (key === 'qr') return t('reportDesign.pieceQr');
  if (key === 'note') return t('reportDesign.pieceNote');
  if (key === 'line') return t('reportDesign.pieceLine');
  return pieces.value.get(key)?.label ?? key;
}

/** A piece that will not be printed for this document. */
function placeholder(item: EditorBlock): string | null {
  if (item.key === 'logo') return design.value?.logo ? null : t('reportDesign.noLogo');
  if (item.key === 'note') return item.text?.trim() ? null : t('reportDesign.noText');
  if (item.key === 'qr') return sample.value?.qr ? null : t('reportDesign.noQr');
  return item.hide && pieces.value.get(item.key)?.empty ? `${pieceLabel(item.key)}: ${t('reportDesign.hiddenHere')}` : null;
}

function html(item: EditorBlock): string {
  const piece = pieces.value.get(item.key);
  return piece ? pieceHtml(piece, item.text) : '';
}

/** The standard text of a piece as plain text. */
const standardText = computed(() => {
  const piece = block.value && pieces.value.get(block.value.key);
  if (!piece || !import.meta.client) return '';
  return new DOMParser().parseFromString(piece.text.replace(/<br>/g, '\n'), 'text/html').body.textContent?.trim() ?? '';
});
const textLabel = computed(() => {
  if (!block.value) return null;
  if (block.value.key === 'note') return t('reportDesign.pieceNote');
  if (block.value.key === 'qr') return t('reportDesign.qrCaption');
  return pieces.value.get(block.value.key)?.textLabel ?? null;
});

async function loadSample(id?: number): Promise<void> {
  const next = await api.post<Sample>(`/reports/${reportId}/design-sample`, id === undefined ? {} : { recordId: id });
  sample.value = next;
  recordId.value = next.record?.id;
}

async function load(): Promise<void> {
  loadError.value = null;
  try {
    await loadSample();
    const loaded = sample.value!;
    const edit = (value: ReportDesign) => toEditor(value, loaded.pieces.map((piece) => piece.key), loaded.columns.map((item) => item.key));
    design.value = edit(loaded.current ?? loaded.default);
    savedJson.value = loaded.current ? JSON.stringify(fromEditor(design.value)) : null;
    // while the original form is in use, only an untouched standard layout may be left without a warning
    startJson.value = JSON.stringify(fromEditor(edit(loaded.default)));
    const report = await api.post<{ records: { model_name: string }[] }>('/model/ir.actions.report/search_read', {
      domain: [['id', '=', reportId]], fields: ['model_name'],
    });
    const model = report.records[0]?.model_name;
    if (model) {
      const found = await api.post<{ records: { id: number; display_name?: string }[] }>(`/model/${encodeURIComponent(model)}/search_read`, {
        domain: [], fields: ['id', 'display_name'], limit: 50, order: 'id desc',
      });
      records.value = found.records;
    }
  } catch (err: unknown) {
    if (!design.value) loadError.value = message(err);
  }
}

async function pickRecord(id: number | undefined): Promise<void> {
  if (id === undefined || id === recordId.value) return;
  try {
    await loadSample(id);
  } catch (err: unknown) {
    toast.add({ title: message(err), color: 'error' });
  }
}

// --- editing -------------------------------------------------------------------------------------
function remember(): void {
  history.value.push(JSON.stringify(design.value));
  if (history.value.length > MAX_HISTORY) history.value.shift();
}

/** One undo step; nothing is kept when `edit` changes nothing. */
function change(edit: (value: EditorDesign) => unknown): void {
  if (!design.value) return;
  const before = JSON.stringify(design.value);
  edit(design.value);
  if (JSON.stringify(design.value) === before) return;
  history.value.push(before);
  if (history.value.length > MAX_HISTORY) history.value.shift();
}

function undo(): void {
  const last = history.value.pop();
  if (last) design.value = JSON.parse(last) as EditorDesign;
}

function reset(): void {
  if (!sample.value) return;
  const { pieces: known, columns: cols, default: standard } = sample.value;
  selected.value = null;
  // the logo is the shop's own, not part of the standard layout
  change((value) => { design.value = { ...toEditor(standard, known.map((piece) => piece.key), cols.map((item) => item.key)), logo: value.logo }; });
}

function newBlock(value: EditorDesign, key: string): EditorBlock {
  return { id: nextId(value), key, align: 'L', ...(pieces.value.get(key)?.canHide ? { hide: true } : {}) };
}

function addPiece(key: string): void {
  if (skipClick) return;
  change((value) => {
    const item = newBlock(value, key);
    if (placeBlock(value, item, { band: 'sum', row: value.bands.sum.length, at: null })) selected.value = { block: item.id };
  });
}

function addColumn(key: string): void {
  if (skipClick) return;
  change((value) => placeColumn(value, { key, label: columns.value.get(key)!.label }, null));
  selected.value = { column: key };
}

function removeSelected(): void {
  const item = block.value;
  if (item && pieces.value.get(item.key)?.required) return;
  if (item) change((value) => removeBlock(value, item.id));
  else if (column.value && design.value!.columns.length > 1) {
    const key = column.value.key;
    change((value) => { value.columns = value.columns.filter((entry) => entry.key !== key); });
  } else return;
  selected.value = null;
}

function shiftColumn(step: -1 | 1): void {
  const key = column.value?.key;
  change((value) => {
    const at = value.columns.findIndex((item) => item.key === key);
    if (at + step >= 0 && at + step < value.columns.length) value.columns.splice(at + step, 0, ...value.columns.splice(at, 1));
  });
}

function onBlockKey(event: KeyboardEvent, id: number): void {
  const actions: Record<string, () => void> = {
    Enter: () => {}, ' ': () => {},
    ArrowUp: () => change((value) => moveBlock(value, id, -1)),
    ArrowDown: () => change((value) => moveBlock(value, id, 1)),
    ArrowLeft: () => change((value) => shiftBlock(value, id, -1)),
    ArrowRight: () => change((value) => shiftBlock(value, id, 1)),
    Delete: removeSelected,
  };
  const action = actions[event.key];
  if (!action) return;
  event.preventDefault();
  selected.value = { block: id };
  action();
  void nextTick(() => desk.value?.querySelector<HTMLElement>(`[data-block="${id}"]`)?.focus());
}

function onColumnKey(event: KeyboardEvent, key: string): void {
  if (!['Enter', ' ', 'ArrowLeft', 'ArrowRight', 'Delete'].includes(event.key)) return;
  event.preventDefault();
  selected.value = { column: key };
  if (event.key === 'ArrowLeft') shiftColumn(-1);
  else if (event.key === 'ArrowRight') shiftColumn(1);
  else if (event.key === 'Delete') removeSelected();
  void nextTick(() => desk.value?.querySelector<HTMLElement>(`[data-column="${key}"]`)?.focus());
}

// --- logo ----------------------------------------------------------------------------------------
async function onLogo(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (!file) return;
  try {
    const image = await createImageBitmap(file);
    let logo: string | null = null;
    // 18 mm high on paper: 240 px is sharp in print; shrink only when the picture is too heavy
    for (const height of [240, 180, 120, 80]) {
      const scale = Math.min(1, height / image.height, (height * 3) / image.width);
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(image.width * scale));
      canvas.height = Math.max(1, Math.round(image.height * scale));
      const context = canvas.getContext('2d')!;
      context.drawImage(image, 0, 0, canvas.width, canvas.height);
      logo = canvas.toDataURL('image/png');
      if (logo.length <= MAX_LOGO) break;
      context.globalCompositeOperation = 'destination-over';
      context.fillStyle = '#ffffff';
      context.fillRect(0, 0, canvas.width, canvas.height);
      logo = canvas.toDataURL('image/jpeg', 0.88);
      if (logo.length <= MAX_LOGO) break;
      logo = null;
    }
    if (!logo) throw new Error('too large');
    change((value) => {
      value.logo = logo;
      if (!usedPieces.value.has('logo')) placeBlock(value, newBlock(value, 'logo'), { band: 'ph', row: 0, at: null });
    });
  } catch {
    toast.add({ title: t('reportDesign.logoFailed'), color: 'error' });
  }
}

// --- drag and drop (pointer events, so it works with a finger too) ---------------------------------
let drag: Drag | null = null;
let skipClick = false;
let target: DropTarget | { before: string | null } | null = null;
const indicator = ref<Indicator | null>(null);
const ghost = ref<{ left: number; top: number; label: string } | null>(null);
const dragging = ref(false);

function startDrag(event: PointerEvent, what: { key?: string; id?: number; column?: string; label: string }): void {
  if (event.button !== 0 || drag) return;
  // a disabled button still reports pointer presses
  if ((event.currentTarget as HTMLButtonElement).disabled) return;
  // on a touch screen the first tap selects, so the page can still be scrolled with a finger
  const isSelected = selected.value && ('block' in selected.value ? selected.value.block === what.id : selected.value.column === what.column);
  if (event.pointerType === 'touch' && (event.currentTarget as HTMLElement).closest('[data-sheet]') && !isSelected) return;
  drag = { ...what, x: event.clientX, y: event.clientY, cx: event.clientX, cy: event.clientY, pointer: event.pointerId, moving: false, frame: 0 };
}

function onMove(event: PointerEvent): void {
  if (!drag || event.pointerId !== drag.pointer) return;
  drag.cx = event.clientX;
  drag.cy = event.clientY;
  if (!drag.moving) {
    if (Math.hypot(drag.cx - drag.x, drag.cy - drag.y) < 6) return;
    drag.moving = true;
    dragging.value = true;
    autoScroll();
  }
  locate();
}

function locate(): void {
  if (!drag || !desk.value) return;
  ghost.value = { left: Math.min(drag.cx + 14, window.innerWidth - 160), top: drag.cy + 14, label: drag.label };
  const area = desk.value.getBoundingClientRect();
  const inside = drag.cx > area.left && drag.cx < area.right && drag.cy > area.top && drag.cy < area.bottom;
  const found = inside ? (drag.column ? columnTarget(drag.cx, drag.cy) : blockTarget(drag.cx, drag.cy, drag.id)) : null;
  target = found?.target ?? null;
  indicator.value = found?.box ?? null;
}

function autoScroll(): void {
  if (!drag || !desk.value) return;
  const area = desk.value.getBoundingClientRect();
  if (drag.cx > area.left && drag.cx < area.right) {
    const step = drag.cy > area.top && drag.cy < area.top + 40 ? -8 : drag.cy > area.bottom - 40 && drag.cy < area.bottom ? 8 : 0;
    if (step) {
      desk.value.scrollTop += step;
      locate();
    }
  }
  drag.frame = requestAnimationFrame(autoScroll);
}

function blockTarget(x: number, y: number, moving?: number): { target: DropTarget; box: Indicator } | null {
  let best: { band: DesignBand; el: HTMLElement; row: number } | null = null;
  let distance = Infinity;
  for (const bandEl of desk.value!.querySelectorAll<HTMLElement>('[data-band]')) {
    const band = bandEl.dataset.band as DesignBand;
    const rows = [...bandEl.querySelectorAll<HTMLElement>('[data-row]')];
    for (const el of rows.length ? rows : [bandEl]) {
      const box = el.getBoundingClientRect();
      const gap = y < box.top ? box.top - y : y > box.bottom ? y - box.bottom : 0;
      if (gap < distance) {
        distance = gap;
        best = { band, el, row: rows.length ? Number(el.dataset.row) : -1 };
      }
    }
  }
  if (!best) return null;
  const { band, el, row } = best;
  const box = el.getBoundingClientRect();
  if (row < 0) return { target: { band, row: 0, at: null }, box: { left: box.left, top: box.top + box.height / 2, width: box.width, height: 4 } };
  const others = design.value!.bands[band][row]!.filter((item) => item.id !== moving);
  if (distance === 0 && others.length > 0 && others.length < 3) {
    for (const [at, cell] of [...el.querySelectorAll<HTMLElement>('[data-block]')].entries()) {
      const side = cell.getBoundingClientRect();
      if (Number(cell.dataset.block) === moving || x < side.left || x > side.right) continue;
      const edge = side.width * 0.3;
      if (x < side.left + edge) return { target: { band, row, at }, box: { left: side.left - 2, top: side.top, width: 4, height: side.height } };
      if (x > side.right - edge) return { target: { band, row, at: at + 1 }, box: { left: side.right - 2, top: side.top, width: 4, height: side.height } };
    }
  }
  const after = y > box.top + box.height / 2;
  return { target: { band, row: after ? row + 1 : row, at: null }, box: { left: box.left, top: (after ? box.bottom : box.top) - 2, width: box.width, height: 4 } };
}

function columnTarget(x: number, y: number): { target: { before: string | null }; box: Indicator } | null {
  const table = desk.value!.querySelector('[data-items] table')?.getBoundingClientRect();
  if (!table || y < table.top - 40 || y > table.bottom + 40) return null;
  for (const cell of desk.value!.querySelectorAll<HTMLElement>('[data-column]')) {
    const box = cell.getBoundingClientRect();
    if (x < box.left + box.width / 2) return { target: { before: cell.dataset.column! }, box: { left: box.left - 2, top: table.top, width: 4, height: table.height } };
  }
  return { target: { before: null }, box: { left: table.right - 2, top: table.top, width: 4, height: table.height } };
}

function endDrag(): Drag | null {
  const ended = drag;
  if (ended) cancelAnimationFrame(ended.frame);
  drag = null;
  indicator.value = null;
  ghost.value = null;
  dragging.value = false;
  return ended;
}

function onUp(event: PointerEvent): void {
  if (!drag || event.pointerId !== drag.pointer) return;
  const ended = endDrag()!;
  const place = target;
  target = null;
  if (!ended.moving) return;
  // the click that follows a drag must not select or add
  skipClick = true;
  setTimeout(() => { skipClick = false; });
  if (!place) return;
  if ('before' in place) {
    const key = ended.column!;
    change((value) => placeColumn(value, value.columns.find((item) => item.key === key) ?? { key, label: columns.value.get(key)!.label }, place.before));
    selected.value = { column: key };
    return;
  }
  change((value) => {
    const item = ended.id === undefined ? newBlock(value, ended.key!) : findBlock(value, ended.id)?.block;
    if (item && placeBlock(value, item, place)) selected.value = { block: item.id };
  });
}

function onKey(event: KeyboardEvent): void {
  if (event.key === 'Escape') endDrag();
}

function select(next: { block: number } | { column: string } | null): void {
  if (!skipClick) selected.value = next;
}

// --- save and preview ----------------------------------------------------------------------------
async function save(value: ReportDesign | null): Promise<void> {
  saving.value = true;
  try {
    await api.post('/model/ir.actions.report/write', { ids: [reportId], values: { design: value } });
    savedJson.value = value ? JSON.stringify(value) : null;
    toast.add({ title: t(value ? 'reportDesign.saved' : 'reportDesign.oldRestored'), color: 'success' });
  } catch (err: unknown) {
    toast.add({ title: message(err), color: 'error' });
  } finally {
    saving.value = false;
    confirmOld.value = false;
  }
}

function closePreview(): void {
  if (previewUrl.value) URL.revokeObjectURL(previewUrl.value);
  previewUrl.value = null;
}

async function preview(): Promise<void> {
  if (!design.value || recordId.value === undefined) return;
  previewing.value = true;
  try {
    const blob = await $fetch<Blob>(`/reports/${reportId}/design-preview`, {
      baseURL: String(config.public.apiBase || '/api'),
      method: 'POST',
      headers: {
        ...(auth.token.value ? { Authorization: `Bearer ${auth.token.value}` } : {}),
        ...(tenant.value ? { 'x-samud-tenant': tenant.value } : {}),
      },
      body: { recordId: recordId.value, design: fromEditor(design.value) },
      responseType: 'blob',
    });
    closePreview();
    previewUrl.value = URL.createObjectURL(blob);
  } catch (err: unknown) {
    const busy = (err as { status?: number }).status === 503;
    toast.add({ title: t(busy ? 'reportDesign.busy' : 'reportDesign.previewFailed'), color: busy ? 'warning' : 'error' });
  } finally {
    previewing.value = false;
  }
}

function onUnload(event: BeforeUnloadEvent): void {
  if (dirty.value) event.preventDefault();
}
onBeforeRouteLeave(() => !dirty.value || window.confirm(t('reportDesign.leave')));

let observer: ResizeObserver | null = null;
/** Fit the paper to the space there is. */
function fit(): void {
  if (!desk.value || !design.value) return;
  const paper = design.value.size === 'A4' ? 794 : 559;
  zoom.value = Math.min(1.1, Math.max(0.4, (desk.value.clientWidth - 24) / paper));
}
watch(() => design.value?.size, () => nextTick(fit));
watch(desk, (el) => {
  observer?.disconnect();
  if (el) {
    observer = new ResizeObserver(fit);
    observer.observe(el);
  }
});

onMounted(() => {
  window.addEventListener('pointermove', onMove);
  window.addEventListener('pointerup', onUp);
  window.addEventListener('pointercancel', endDrag);
  window.addEventListener('keydown', onKey);
  window.addEventListener('beforeunload', onUnload);
  void load();
});
onBeforeUnmount(() => {
  window.removeEventListener('pointermove', onMove);
  window.removeEventListener('pointerup', onUp);
  window.removeEventListener('pointercancel', endDrag);
  window.removeEventListener('keydown', onKey);
  window.removeEventListener('beforeunload', onUnload);
  observer?.disconnect();
  endDrag();
  closePreview();
});

const bandLabel = computed<Record<DesignBand, string>>(() => ({ ph: t('reportDesign.bandPage'), head: t('reportDesign.bandHead'), sum: t('reportDesign.bandSum') }));
const alignOptions = computed<{ value: DesignAlign; label: string }[]>(() => [
  { value: 'L', label: t('reportDesign.left') }, { value: 'C', label: t('reportDesign.center') }, { value: 'R', label: t('reportDesign.right') },
]);
const pageOptions = computed(() => [{ value: 'off' as const, label: t('reportDesign.none') }, ...alignOptions.value]);
</script>

<template>
  <div class="flex flex-col -m-4 sm:-m-6 h-[calc(100dvh-var(--ui-header-height))] min-h-[34rem]">
    <div class="flex flex-wrap items-center gap-2 px-4 py-3 border-b border-default">
      <UButton icon="i-lucide-arrow-left" color="neutral" variant="ghost" to="/studio/reports" :aria-label="t('reportDesign.back')" />
      <div class="mr-auto min-w-0 flex-1 basis-56">
        <h1 class="font-semibold truncate">{{ t('reportDesign.title') }}<span v-if="sample" class="text-muted font-normal"> · {{ sample.name }}</span></h1>
        <p class="text-sm text-muted" role="status" data-testid="design-status">{{ design ? status : '' }}</p>
      </div>
      <template v-if="design">
        <UButton icon="i-lucide-undo-2" color="neutral" variant="outline" :aria-label="t('reportDesign.undo')" :label="t('reportDesign.undo')" :ui="{ label: 'hidden sm:block' }" :disabled="!history.length" @click="undo" />
        <UButton color="neutral" variant="outline" :label="t('reportDesign.reset')" @click="reset" />
        <UButton icon="i-lucide-eye" color="neutral" variant="outline" :label="t('reportDesign.preview')" :loading="previewing" :disabled="recordId === undefined" data-testid="design-preview" @click="preview" />
        <UButton icon="i-lucide-check" :label="t('reportDesign.use')" :loading="saving" :disabled="active && !dirty" data-testid="design-save" @click="save(fromEditor(design))" />
      </template>
    </div>

    <div v-if="loadError" class="p-6">
      <UAlert color="error" variant="subtle" icon="i-lucide-alert-circle" :title="t('reportDesign.failed')" :description="loadError">
        <template #actions><UButton size="xs" color="error" variant="outline" :label="t('reportDesign.retry')" @click="load" /></template>
      </UAlert>
    </div>
    <div v-else-if="!design || !sample" class="p-12 text-center text-muted">{{ t('reportDesign.loading') }}</div>

    <div v-else class="flex-1 min-h-0 flex flex-col lg:grid lg:grid-cols-[16rem_minmax(0,1fr)_17rem]" :class="dragging ? 'select-none cursor-grabbing' : ''">
      <!-- pieces -->
      <aside class="order-2 lg:order-none max-h-[34%] lg:max-h-none overflow-y-auto p-4 border-t lg:border-t-0 lg:border-r border-default space-y-5" :class="block || column ? 'hidden lg:block' : ''">
        <section>
          <h2 class="text-sm font-semibold">{{ t('reportDesign.pieces') }}</h2>
          <p class="text-sm text-muted mb-2">{{ t('reportDesign.piecesHint') }}</p>
          <div class="grid grid-cols-2 gap-2">
            <button
              v-for="piece in sample.pieces"
              :key="piece.key"
              type="button"
              class="rounded-md border border-default px-2.5 py-2 text-sm text-left touch-none cursor-grab hover:border-primary disabled:opacity-45 disabled:cursor-default"
              :disabled="!piece.repeatable && usedPieces.has(piece.key)"
              :data-testid="`piece-${piece.key}`"
              @pointerdown="startDrag($event, { key: piece.key, label: pieceLabel(piece.key) })"
              @click="addPiece(piece.key)"
            >
              {{ pieceLabel(piece.key) }}
            </button>
          </div>
        </section>
        <section v-if="freeColumns.length">
          <h2 class="text-sm font-semibold">{{ t('reportDesign.columns') }}</h2>
          <p class="text-sm text-muted mb-2">{{ t('reportDesign.columnsHint') }}</p>
          <div class="grid grid-cols-2 gap-2">
            <button
              v-for="item in freeColumns"
              :key="item.key"
              type="button"
              class="rounded-md border border-default px-2.5 py-2 text-sm text-left touch-none cursor-grab hover:border-primary"
              :data-testid="`column-${item.key}`"
              @pointerdown="startDrag($event, { column: item.key, label: item.label })"
              @click="addColumn(item.key)"
            >
              {{ item.label }}
            </button>
          </div>
        </section>
      </aside>

      <!-- paper -->
      <div class="order-1 lg:order-none flex-1 min-h-0 min-w-0 flex flex-col bg-elevated">
        <div class="flex flex-wrap items-center gap-2 px-3 py-2 text-sm">
          <template v-if="sample.record">
            <span class="text-muted">{{ t('reportDesign.sample') }}</span>
            <USelectMenu
              :model-value="recordId"
              value-key="value"
              :items="recordOptions"
              class="w-56"
              :aria-label="t('reportDesign.sample')"
              @update:model-value="pickRecord"
            />
          </template>
          <span v-else class="text-muted">{{ t('reportDesign.noSample') }}</span>
        </div>
        <div ref="desk" class="flex-1 min-h-0 overflow-auto p-3" @click.self="select(null)">
          <!-- same measures as the PDF: 794 px is 210 mm -->
          <div
            data-sheet
            class="rd mx-auto shadow-lg design-sheet"
            :class="[`rd-${design.style}`, `rd-${design.size}`, dragging ? 'design-dragging' : '']"
            :style="{ ...sheetVars, zoom }"
            @click.self="select(null)"
          >
            <template v-for="band in DESIGN_BANDS" :key="band">
              <div v-if="band === 'sum'" data-items class="design-items" @click.self="select(null)">
                <table class="rd-items">
                  <thead>
                    <tr>
                      <th
                        v-for="item in design.columns"
                        :key="item.key"
                        tabindex="0"
                        :data-column="item.key"
                        :class="{ 'rd-num': columns.get(item.key)?.num, 'design-on': column?.key === item.key }"
                        @pointerdown="startDrag($event, { column: item.key, label: item.label })"
                        @click="select({ column: item.key })"
                        @keydown="onColumnKey($event, item.key)"
                      >{{ item.label }}</th>
                    </tr>
                  </thead>
                  <tbody>
                    <tr v-for="(row, index) in sample.rows" :key="index">
                      <!-- eslint-disable-next-line vue/no-v-html -- escaped and sanitized by the engine -->
                      <td v-for="item in design.columns" :key="item.key" :class="{ 'rd-num': columns.get(item.key)?.num }" v-html="row[columns.get(item.key)?.index ?? -1]" />
                    </tr>
                    <tr v-if="sample.rowCount > sample.rows.length">
                      <td :colspan="design.columns.length" class="design-more">{{ t('reportDesign.moreRows').replace('{count}', String(sample.rowCount - sample.rows.length)) }}</td>
                    </tr>
                  </tbody>
                </table>
              </div>
              <div :data-band="band" class="design-band" @click.self="select(null)">
                <span class="design-name">{{ bandLabel[band] }}</span>
                <div v-if="!design.bands[band].length" class="design-drop">{{ t('reportDesign.dropHere') }}</div>
                <table v-for="(row, index) in design.bands[band]" :key="row.map((item) => item.id).join('-')" class="rd-row" :data-row="index">
                  <tbody>
                    <tr>
                      <td
                        v-for="item in row"
                        :key="item.id"
                        tabindex="0"
                        :data-block="item.id"
                        :data-piece="item.key"
                        :aria-label="pieceLabel(item.key)"
                        class="rd-b"
                        :class="[`rd-${item.align}`, block?.id === item.id ? 'design-on' : '']"
                        @pointerdown="startDrag($event, { id: item.id, key: item.key, label: pieceLabel(item.key) })"
                        @click="select({ block: item.id })"
                        @keydown="onBlockKey($event, item.id)"
                      >
                        <div v-if="placeholder(item)" class="design-empty">{{ placeholder(item) }}</div>
                        <!-- eslint-disable-next-line vue/no-v-html -- escaped and sanitized by the engine, own text escaped by pieceHtml -->
                        <div v-else v-html="html(item)" />
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </template>
            <div v-if="design.page !== 'off'" class="design-page" :class="`rd-${design.page}`">{{ sample.pageLabel }} 1 / 1</div>
          </div>
        </div>
      </div>

      <!-- settings -->
      <aside class="order-3 max-h-[42%] lg:max-h-none overflow-y-auto p-4 border-t lg:border-t-0 lg:border-l border-default space-y-6" :class="block || column ? '' : 'max-lg:max-h-[26%]'">
        <section v-if="block" class="space-y-3" data-testid="design-inspector">
          <div class="flex items-center justify-between">
            <h2 class="text-sm font-semibold">{{ pieceLabel(block.key) }}</h2>
            <UButton icon="i-lucide-x" size="xs" color="neutral" variant="ghost" :aria-label="t('reportDesign.close')" @click="select(null)" />
          </div>
          <template v-if="block.key === 'logo'">
            <UButton icon="i-lucide-image" color="neutral" variant="outline" :label="t(design.logo ? 'reportDesign.changeLogo' : 'reportDesign.pickLogo')" @click="fileInput?.click()" />
          </template>
          <UFormField v-if="textLabel" :label="textLabel">
            <UTextarea
              v-model="block.text"
              :rows="3"
              :maxlength="500"
              :placeholder="standardText"
              class="w-full"
              @focus="remember"
              @blur="history.length && history[history.length - 1] === JSON.stringify(design) && history.pop()"
            />
          </UFormField>
          <div v-if="block.key !== 'line'" class="flex gap-1" role="group" :aria-label="t('reportDesign.align')">
            <UButton
              v-for="option in alignOptions"
              :key="option.value"
              class="flex-1 justify-center"
              color="neutral"
              size="sm"
              :variant="block.align === option.value ? 'solid' : 'outline'"
              :aria-pressed="block.align === option.value"
              :label="option.label"
              @click="change(() => { block!.align = option.value; })"
            />
          </div>
          <UCheckbox
            v-if="pieces.get(block.key)?.canHide"
            :model-value="block.hide === true"
            :label="t('reportDesign.hideEmpty')"
            @update:model-value="(value) => change(() => { block!.hide = value === true; })"
          />
          <div class="flex gap-1">
            <UButton class="flex-1 justify-center" size="sm" color="neutral" variant="outline" icon="i-lucide-arrow-up" :label="t('reportDesign.up')" @click="change((value) => moveBlock(value, block!.id, -1))" />
            <UButton class="flex-1 justify-center" size="sm" color="neutral" variant="outline" icon="i-lucide-arrow-down" :label="t('reportDesign.down')" @click="change((value) => moveBlock(value, block!.id, 1))" />
          </div>
          <p v-if="pieces.get(block.key)?.required" class="text-sm text-muted">{{ t('reportDesign.required') }}</p>
          <UButton v-else size="sm" color="error" variant="soft" icon="i-lucide-trash-2" :label="t('reportDesign.remove')" @click="removeSelected" />
        </section>

        <section v-else-if="column" class="space-y-3" data-testid="design-inspector">
          <div class="flex items-center justify-between">
            <h2 class="text-sm font-semibold">{{ t('reportDesign.column') }} {{ columns.get(column.key)?.label }}</h2>
            <UButton icon="i-lucide-x" size="xs" color="neutral" variant="ghost" :aria-label="t('reportDesign.close')" @click="select(null)" />
          </div>
          <UFormField :label="t('reportDesign.columnTitle')">
            <UInput
              v-model="column.label"
              :maxlength="80"
              class="w-full"
              @focus="remember"
              @blur="history.length && history[history.length - 1] === JSON.stringify(design) && history.pop()"
            />
          </UFormField>
          <div class="flex gap-1">
            <UButton class="flex-1 justify-center" size="sm" color="neutral" variant="outline" icon="i-lucide-arrow-left" :label="t('reportDesign.toLeft')" @click="shiftColumn(-1)" />
            <UButton class="flex-1 justify-center" size="sm" color="neutral" variant="outline" icon="i-lucide-arrow-right" :label="t('reportDesign.toRight')" @click="shiftColumn(1)" />
          </div>
          <UButton size="sm" color="error" variant="soft" icon="i-lucide-trash-2" :label="t('reportDesign.remove')" :disabled="design.columns.length < 2" @click="removeSelected" />
        </section>
        <p v-else class="text-sm text-muted">{{ t('reportDesign.selectHint') }}</p>

        <section class="space-y-3">
          <h2 class="text-sm font-semibold">{{ t('reportDesign.look') }}</h2>
          <div class="flex flex-wrap items-center gap-2.5">
            <button
              v-for="color in COLORS"
              :key="color"
              type="button"
              class="size-7 rounded-full border-2 border-default"
              :class="design.color === color ? 'ring-2 ring-primary ring-offset-2 ring-offset-default' : ''"
              :style="{ background: color }"
              :aria-label="color"
              :aria-pressed="design.color === color"
              @click="change((value) => { value.color = color; })"
            />
            <input
              type="color"
              class="size-8 cursor-pointer"
              :value="design.color"
              :aria-label="t('reportDesign.ownColor')"
              :title="t('reportDesign.ownColor')"
              @change="(event: Event) => change((value) => { value.color = (event.target as HTMLInputElement).value.toLowerCase(); })"
            >
          </div>
          <div class="flex gap-1" role="group" :aria-label="t('reportDesign.table')">
            <UButton v-for="style in (['plain', 'grid'] as const)" :key="style" class="flex-1 justify-center" size="sm" color="neutral" :variant="design.style === style ? 'solid' : 'outline'" :aria-pressed="design.style === style" :label="t(style === 'plain' ? 'reportDesign.plain' : 'reportDesign.grid')" @click="change((value) => { value.style = style; })" />
          </div>
          <div class="flex gap-1" role="group" :aria-label="t('reportDesign.paper')">
            <UButton v-for="size in (['A4', 'A5'] as const)" :key="size" class="flex-1 justify-center" size="sm" color="neutral" :variant="design.size === size ? 'solid' : 'outline'" :aria-pressed="design.size === size" :label="size" @click="change((value) => { value.size = size; })" />
          </div>
          <UFormField :label="t('reportDesign.pageNumber')">
            <USelect :model-value="design.page" :items="pageOptions" class="w-full" @update:model-value="(page) => change((value) => { value.page = page; })" />
          </UFormField>
          <div class="flex flex-wrap gap-2">
            <UButton size="sm" icon="i-lucide-image" color="neutral" variant="outline" :label="t(design.logo ? 'reportDesign.changeLogo' : 'reportDesign.pickLogo')" @click="fileInput?.click()" />
            <UButton v-if="design.logo" size="sm" color="neutral" variant="ghost" :label="t('reportDesign.noLogoUse')" @click="change((value) => { value.logo = null; })" />
          </div>
          <input ref="fileInput" type="file" accept="image/png,image/jpeg,image/webp" class="hidden" data-testid="design-logo" @change="onLogo">
        </section>

        <section v-if="active">
          <UButton size="sm" color="neutral" variant="link" class="px-0" :label="t('reportDesign.backToOld')" @click="confirmOld = true" />
        </section>
      </aside>
    </div>

    <div v-if="indicator" class="fixed z-50 rounded bg-primary pointer-events-none" :style="{ left: `${indicator.left}px`, top: `${indicator.top}px`, width: `${indicator.width}px`, height: `${indicator.height}px` }" />
    <div v-if="ghost" class="fixed z-50 rounded-md bg-primary text-inverted text-sm font-medium px-3 py-1.5 pointer-events-none" :style="{ left: `${ghost.left}px`, top: `${ghost.top}px` }">{{ ghost.label }}</div>

    <UModal :open="previewUrl !== null" :title="t('reportDesign.previewTitle')" :description="t('reportDesign.previewNote')" :ui="{ content: 'max-w-4xl' }" @update:open="(open) => { if (!open) closePreview(); }">
      <template #body>
        <iframe v-if="previewUrl" :src="previewUrl" :title="t('reportDesign.previewTitle')" class="w-full h-[68vh] rounded border border-default bg-white" />
      </template>
      <template #footer>
        <UButton v-if="previewUrl" color="neutral" variant="outline" icon="i-lucide-external-link" :label="t('reportDesign.openTab')" :to="previewUrl" target="_blank" external />
      </template>
    </UModal>

    <UModal v-model:open="confirmOld" :title="t('reportDesign.backToOld')" :description="t('reportDesign.backToOldNote')">
      <template #footer>
        <UButton color="neutral" variant="outline" :label="t('reportDesign.cancel')" @click="confirmOld = false" />
        <UButton :label="t('reportDesign.backToOld')" :loading="saving" @click="save(null)" />
      </template>
    </UModal>
  </div>
</template>

<style scoped>
.design-sheet {
  background: #fff;
  width: 794px;
  min-height: 1123px;
  padding: 53px;
  position: relative;
}
.design-sheet.rd-A5 {
  width: 559px;
  min-height: 794px;
  padding: 38px;
}
.design-sheet td[data-block],
.design-sheet th[data-column] {
  cursor: grab;
  user-select: none;
  outline: 1px dashed transparent;
}
.design-sheet td[data-block]:hover,
.design-sheet th[data-column]:hover {
  outline-color: #7fa9ee;
}
.design-sheet .design-on {
  outline: 2px solid #1d5fd1 !important;
  touch-action: none;
}
.design-sheet td:focus-visible,
.design-sheet th:focus-visible {
  outline: 2px solid #1d5fd1;
}
.design-band {
  position: relative;
}
.design-name {
  display: none;
  position: absolute;
  right: 0;
  top: -16px;
  font-size: 11px;
  line-height: 1.3;
  background: #e3ebf9;
  color: #24447c;
  padding: 1px 7px;
  border-radius: 4px;
  z-index: 1;
}
.design-dragging .design-name {
  display: block;
}
.design-dragging .design-band {
  outline: 1px solid #b9cbea;
}
.design-drop,
.design-empty {
  color: #5d6878;
  border: 1px dashed #b9c2d0;
  border-radius: 4px;
  padding: 7px;
  text-align: center;
  font-size: 12px;
}
.design-more {
  text-align: center;
  color: #5d6878;
}
.design-page {
  position: absolute;
  bottom: 18px;
  left: 45px;
  right: 45px;
  font-size: 9px;
  color: #475569;
}
</style>
