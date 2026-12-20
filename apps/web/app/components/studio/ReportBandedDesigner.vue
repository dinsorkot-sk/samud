<script setup lang="ts">
import {
  cloneDesign,
  createDefaultElement,
  createPresetDesign,
  generateQrDataUrl,
  getPaperDimensionsMm,
  REPORT_FONT_OPTIONS,
  THAI_REPORT_PRESETS,
  uid,
  validateDesignFields,
  type ElementType,
  type FieldFormat,
  type PaperSize,
  type ReportBand,
  type ReportDesign,
  type ReportElement,
  type TableColumnDef,
  type TextAlign,
  type ThaiPresetId,
} from '~/utils/reportDesigner';

interface PdfMargins {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

interface ModelFieldItem {
  name: string;
  label: string;
  type: string;
  comodel?: string;
}

interface SampleRecord {
  id: number;
  display_name?: string;
  name?: string;
}

const props = defineProps<{
  modelValue: ReportDesign;
  paperSize: PaperSize;
  landscape: boolean;
  margins: PdfMargins;
  modelFields: ModelFieldItem[];
  sampleRecords: SampleRecord[];
  selectedSampleId?: number;
  saving?: boolean;
  creatingSample?: boolean;
  previewLoading?: boolean;
  pdfLoading?: boolean;
}>();

const emit = defineEmits<{
  (e: 'update:modelValue', value: ReportDesign): void;
  (e: 'update:paperSize', value: PaperSize): void;
  (e: 'update:landscape', value: boolean): void;
  (e: 'update:margins', value: PdfMargins): void;
  (e: 'update:selectedSampleId', value: number | undefined): void;
  (e: 'createSample'): void;
  (e: 'save'): void;
  (e: 'preview'): void;
  (e: 'testPdf'): void;
  (e: 'switchMode', mode: 'design' | 'preview' | 'html'): void;
}>();

const { t } = useI18n();

const PX_PER_MM = 3.7795275591;
const GRID_MM = 2;

const ZOOM_LEVELS = [0.5, 0.75, 1, 1.25, 1.5, 2];
const ZOOM_OPTIONS = ZOOM_LEVELS.map((value) => ({ label: `${Math.round(value * 100)}%`, value }));

const PAPER_SIZES: Array<{ label: string; value: PaperSize }> = [
  { label: 'A4', value: 'A4' },
  { label: 'A5', value: 'A5' },
  { label: 'A3', value: 'A3' },
  { label: 'Letter', value: 'Letter' },
  { label: 'Legal', value: 'Legal' },
];

const TOOLBOX_ICONS: Array<{ type: ElementType; icon: string }> = [
  { type: 'label', icon: 'i-lucide-type' },
  { type: 'field', icon: 'i-lucide-braces' },
  { type: 'summary', icon: 'i-lucide-sigma' },
  { type: 'table', icon: 'i-lucide-table' },
  { type: 'image', icon: 'i-lucide-image' },
  { type: 'qrcode', icon: 'i-lucide-qr-code' },
  { type: 'line', icon: 'i-lucide-minus' },
  { type: 'box', icon: 'i-lucide-square' },
  { type: 'page_info', icon: 'i-lucide-hash' },
];
const toolboxItems = computed(() => TOOLBOX_ICONS.map((item) => ({ ...item, label: t(`rd.e.${item.type}`) })));

const FORMATS: FieldFormat[] = ['none', 'date', 'datetime', 'currency_thb', 'bahttext'];
const formatOptions = computed(() => FORMATS.map((value) => ({ label: t(`rd.f.${value}`), value })));
const summaryOptions = computed(() => [{ label: t('rd.s.sum'), value: 'sum' }, { label: t('rd.s.count'), value: 'count' }]);

const ALIGN_OPTIONS: Array<{ label: string; value: TextAlign; icon: string }> = [
  { label: 'Left', value: 'left', icon: 'i-lucide-align-left' },
  { label: 'Center', value: 'center', icon: 'i-lucide-align-center' },
  { label: 'Right', value: 'right', icon: 'i-lucide-align-right' },
];

const RESIZE_HANDLES = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'] as const;
type ResizeHandle = (typeof RESIZE_HANDLES)[number];

const leftTab = ref<'toolbox' | 'fields'>('toolbox');
type RibbonTab = 'home' | 'insert' | 'page' | 'arrange' | 'view';
const RIBBON_TABS: RibbonTab[] = ['home', 'insert', 'page', 'arrange', 'view'];
const ribbonTab = ref<RibbonTab>('home');
const showRulers = ref(true);
const explorerOpen = ref(true);
const canvasEl = ref<HTMLElement | null>(null);
const fieldSearch = ref('');
const zoom = ref(1);
const snapToGrid = ref(true);

const selectedBandId = ref<string | null>(props.modelValue.bands[1]?.id ?? props.modelValue.bands[0]?.id ?? null);
const selectedElementIds = ref<string[]>([]);
const selectedElementId = computed(() => selectedElementIds.value[selectedElementIds.value.length - 1] ?? null);
const dragOverBandId = ref<string | null>(null);

// Undo / Redo history
const historyPast = ref<ReportDesign[]>([]);
const historyFuture = ref<ReportDesign[]>([]);
const canUndo = computed(() => historyPast.value.length > 0);
const canRedo = computed(() => historyFuture.value.length > 0);

// Smart alignment guides shown during move
const activeGuideXMm = ref<number | null>(null);
const activeGuideYMm = ref<number | null>(null);
const activeGuideBandId = ref<string | null>(null);

const scale = computed(() => PX_PER_MM * zoom.value);

const paperDims = computed(() => getPaperDimensionsMm(props.paperSize, props.landscape));
const printableWidthMm = computed(() => Math.max(40, paperDims.value.widthMm - props.margins.left - props.margins.right));
const canvasWidthPx = computed(() => Math.round(printableWidthMm.value * scale.value));

const rulerTicks = computed(() => {
  const ticks: Array<{ mm: number; leftPx: number; major: boolean }> = [];
  const total = Math.ceil(printableWidthMm.value);
  for (let mm = 0; mm <= total; mm += 5) {
    ticks.push({ mm, leftPx: mm * scale.value, major: mm % 10 === 0 });
  }
  return ticks;
});

const filteredFields = computed(() => {
  const q = fieldSearch.value.trim().toLowerCase();
  if (!q) return props.modelFields;
  return props.modelFields.filter(
    (f) => f.name.toLowerCase().includes(q) || f.label.toLowerCase().includes(q) || f.type.toLowerCase().includes(q),
  );
});

const sampleOptions = computed(() =>
  props.sampleRecords.map((r) => ({
    label: `#${r.id} — ${r.display_name || r.name || 'Record'}`,
    value: r.id,
  })),
);

const selectedBand = computed<ReportBand | null>(() => {
  if (selectedElementId.value) {
    for (const band of props.modelValue.bands) {
      if (band.elements.some((el) => el.id === selectedElementId.value)) return band;
    }
  }
  return props.modelValue.bands.find((b) => b.id === selectedBandId.value) ?? props.modelValue.bands[0] ?? null;
});

const selectedElement = computed<ReportElement | null>(() => {
  if (!selectedElementId.value) return null;
  for (const band of props.modelValue.bands) {
    const found = band.elements.find((el) => el.id === selectedElementId.value);
    if (found) return found;
  }
  return null;
});

function snap(mm: number): number {
  const rounded = snapToGrid.value ? Math.round(mm / GRID_MM) * GRID_MM : Math.round(mm * 2) / 2;
  return Math.max(0, Math.round(rounded * 10) / 10);
}

function mutateDesign(fn: (draft: ReportDesign) => void, recordHistory = true): void {
  if (recordHistory) {
    historyPast.value.push(cloneDesign(props.modelValue));
    if (historyPast.value.length > 50) historyPast.value.shift();
    historyFuture.value = [];
  }
  const draft = cloneDesign(props.modelValue);
  fn(draft);
  emit('update:modelValue', draft);
}

function undo(): void {
  const prev = historyPast.value.pop();
  if (!prev) return;
  historyFuture.value.push(cloneDesign(props.modelValue));
  emit('update:modelValue', prev);
}

function redo(): void {
  const next = historyFuture.value.pop();
  if (!next) return;
  historyPast.value.push(cloneDesign(props.modelValue));
  emit('update:modelValue', next);
}

function selectBand(bandId: string): void {
  selectedBandId.value = bandId;
  selectedElementIds.value = [];
}

function selectElement(bandId: string, elementId: string, additive = false): void {
  selectedBandId.value = bandId;
  if (additive) {
    if (selectedElementIds.value.includes(elementId)) {
      selectedElementIds.value = selectedElementIds.value.filter((id) => id !== elementId);
    } else {
      selectedElementIds.value = [...selectedElementIds.value, elementId];
    }
  } else {
    selectedElementIds.value = [elementId];
  }
}

function alignSelected(mode: 'left' | 'center' | 'right' | 'top' | 'middle' | 'bottom'): void {
  if (selectedElementIds.value.length < 2) return;
  const ids = new Set(selectedElementIds.value);
  mutateDesign((draft) => {
    const items: ReportElement[] = [];
    for (const band of draft.bands) {
      for (const el of band.elements) {
        if (ids.has(el.id)) items.push(el);
      }
    }
    if (items.length < 2) return;
    if (mode === 'left') {
      const target = Math.min(...items.map((el) => el.xMm));
      items.forEach((el) => { el.xMm = snap(target); });
    } else if (mode === 'right') {
      const target = Math.max(...items.map((el) => el.xMm + el.wMm));
      items.forEach((el) => { el.xMm = snap(Math.max(0, target - el.wMm)); });
    } else if (mode === 'center') {
      const minX = Math.min(...items.map((el) => el.xMm));
      const maxX = Math.max(...items.map((el) => el.xMm + el.wMm));
      const mid = (minX + maxX) / 2;
      items.forEach((el) => { el.xMm = snap(Math.max(0, mid - el.wMm / 2)); });
    } else if (mode === 'top') {
      const target = Math.min(...items.map((el) => el.yMm));
      items.forEach((el) => { el.yMm = snap(target); });
    } else if (mode === 'bottom') {
      const target = Math.max(...items.map((el) => el.yMm + el.hMm));
      items.forEach((el) => { el.yMm = snap(Math.max(0, target - el.hMm)); });
    } else if (mode === 'middle') {
      const minY = Math.min(...items.map((el) => el.yMm));
      const maxY = Math.max(...items.map((el) => el.yMm + el.hMm));
      const mid = (minY + maxY) / 2;
      items.forEach((el) => { el.yMm = snap(Math.max(0, mid - el.hMm / 2)); });
    }
  });
}

function addElementToBand(bandId: string, type: ElementType, partial?: Partial<ReportElement>): void {
  const el = createDefaultElement(type, partial);
  if (el.type === 'qrcode' && !el.imageDataUrl) {
    el.imageDataUrl = generateQrDataUrl(el.qrValue || 'https://nexa.erp/doc');
  }
  mutateDesign((draft) => {
    const band = draft.bands.find((b) => b.id === bandId);
    if (!band) return;
    if (partial?.xMm === undefined) {
      el.xMm = snap(Math.min(el.xMm, Math.max(0, printableWidthMm.value - el.wMm)));
    }
    if (partial?.yMm === undefined) {
      el.yMm = snap(Math.min(el.yMm + band.elements.length * 2, Math.max(0, band.heightMm - Math.min(el.hMm, 8))));
    }
    if (el.type === 'table' || el.type === 'line') {
      el.wMm = Math.min(el.wMm, Math.max(20, printableWidthMm.value - el.xMm - 2));
    }
    band.elements.push(el);
  });
  selectedBandId.value = bandId;
  selectedElementIds.value = [el.id];
}

function onImageFileSelected(event: Event): void {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    if (typeof reader.result === 'string') {
      updateElementProp('imageDataUrl', reader.result);
    }
  };
  reader.readAsDataURL(file);
  input.value = '';
}

function onQrValueChanged(val: string): void {
  updateElementProp('qrValue', val);
  updateElementProp('imageDataUrl', generateQrDataUrl(val));
}

const PRESET_OPTIONS = THAI_REPORT_PRESETS.map((p) => ({ label: p.label, value: p.id }));

function applyPreset(presetId: ThaiPresetId): void {
  if (!presetId) return;
  historyPast.value.push(cloneDesign(props.modelValue));
  if (historyPast.value.length > 50) historyPast.value.shift();
  historyFuture.value = [];
  const next = createPresetDesign(presetId, props.modelFields);
  selectedBandId.value = next.bands[1]?.id ?? next.bands[0]?.id ?? null;
  selectedElementIds.value = [];
  emit('update:modelValue', next);
}

const fieldErrors = computed(() => validateDesignFields(props.modelValue, props.modelFields));

const allFieldOptions = computed(() =>
  props.modelFields.map((f) => ({ label: `${f.name} (${f.label})`, value: f.name })),
);

const relationFieldOptions = computed(() =>
  props.modelFields
    .filter((f) => f.type === 'one2many' || f.type === 'many2many')
    .map((f) => ({ label: `${f.name} (${f.label})`, value: f.name })),
);

const hasVisibleGroupBands = computed(() =>
  props.modelValue.bands.some((b) => (b.type === 'group_header' || b.type === 'group_footer') && b.visible),
);

function toggleGroupBands(): void {
  mutateDesign((draft) => {
    const gh = draft.bands.find((b) => b.type === 'group_header');
    const gf = draft.bands.find((b) => b.type === 'group_footer');
    const nextVisible = !hasVisibleGroupBands.value;
    if (gh) gh.visible = nextVisible;
    if (gf) gf.visible = nextVisible;
  });
}

function updateBandGroupBy(bandId: string, fieldName: string): void {
  mutateDesign((draft) => {
    const band = draft.bands.find((b) => b.id === bandId);
    if (band) band.groupByField = fieldName;
  });
}

function addFieldToActiveBand(field: ModelFieldItem): void {
  const bandId = selectedBand.value?.id ?? props.modelValue.bands[0]?.id;
  if (!bandId) return;
  if (field.type === 'one2many' || field.type === 'many2many') {
    addElementToBand(bandId, 'table', { fieldName: field.name });
  } else {
    addElementToBand(bandId, 'field', {
      fieldName: field.name,
      format: field.type === 'date' ? 'date' : field.type === 'datetime' ? 'datetime' : 'none',
    });
  }
}

function deleteSelectedElement(): void {
  if (!selectedElementIds.value.length) return;
  const ids = new Set(selectedElementIds.value);
  mutateDesign((draft) => {
    for (const band of draft.bands) {
      band.elements = band.elements.filter((el) => !ids.has(el.id));
    }
  });
  selectedElementIds.value = [];
}

function toggleBandVisible(bandId: string): void {
  mutateDesign((draft) => {
    const band = draft.bands.find((b) => b.id === bandId);
    if (band) band.visible = !band.visible;
  });
}

function updateBandHeight(bandId: string, heightMm: number): void {
  const next = Math.max(8, Math.min(200, Math.round(heightMm)));
  mutateDesign((draft) => {
    const band = draft.bands.find((b) => b.id === bandId);
    if (band) band.heightMm = next;
  });
}

function updateElementProp<K extends keyof ReportElement>(key: K, value: ReportElement[K]): void {
  const id = selectedElementId.value;
  if (!id) return;
  mutateDesign((draft) => {
    for (const band of draft.bands) {
      const el = band.elements.find((item) => item.id === id);
      if (el) {
        el[key] = value;
        return;
      }
    }
  });
}

function updateElementStyle<K extends keyof ReportElement['style']>(key: K, value: ReportElement['style'][K]): void {
  const id = selectedElementId.value;
  if (!id) return;
  mutateDesign((draft) => {
    for (const band of draft.bands) {
      const el = band.elements.find((item) => item.id === id);
      if (el) {
        el.style[key] = value;
        return;
      }
    }
  });
}

function addTableColumn(): void {
  const el = selectedElement.value;
  if (!el || el.type !== 'table') return;
  const cols: TableColumnDef[] = [...(el.columns ?? []), { id: uid('col'), header: 'Column', field: 'name', widthPct: 20, align: 'left' }];
  updateElementProp('columns', cols);
}

function removeTableColumn(colId: string): void {
  const el = selectedElement.value;
  if (!el || el.type !== 'table') return;
  updateElementProp('columns', (el.columns ?? []).filter((c) => c.id !== colId));
}

function updateTableColumn<K extends keyof TableColumnDef>(colId: string, key: K, value: TableColumnDef[K]): void {
  const el = selectedElement.value;
  if (!el || el.type !== 'table') return;
  updateElementProp('columns', (el.columns ?? []).map((c) => (c.id === colId ? { ...c, [key]: value } : c)));
}

// Drag from toolbox / field list onto band
function onToolboxDragStart(event: DragEvent, type: ElementType): void {
  if (!event.dataTransfer) return;
  event.dataTransfer.setData('application/x-nexa-report', JSON.stringify({ kind: 'toolbox', type }));
  event.dataTransfer.effectAllowed = 'copy';
}

function onFieldDragStart(event: DragEvent, field: ModelFieldItem): void {
  if (!event.dataTransfer) return;
  event.dataTransfer.setData('application/x-nexa-report', JSON.stringify({ kind: 'field', field }));
  event.dataTransfer.effectAllowed = 'copy';
}

function onBandDragOver(event: DragEvent, bandId: string): void {
  event.preventDefault();
  dragOverBandId.value = bandId;
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
}

function onBandDragLeave(bandId: string): void {
  if (dragOverBandId.value === bandId) dragOverBandId.value = null;
}

function onBandDrop(event: DragEvent, band: ReportBand): void {
  event.preventDefault();
  dragOverBandId.value = null;
  const raw = event.dataTransfer?.getData('application/x-nexa-report');
  if (!raw) return;
  const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
  const xMm = snap((event.clientX - rect.left) / scale.value);
  const yMm = snap((event.clientY - rect.top) / scale.value);
  try {
    const payload = JSON.parse(raw) as { kind: 'toolbox'; type: ElementType } | { kind: 'field'; field: ModelFieldItem };
    if (payload.kind === 'toolbox') {
      addElementToBand(band.id, payload.type, { xMm, yMm });
    } else if (payload.kind === 'field') {
      const f = payload.field;
      if (f.type === 'one2many' || f.type === 'many2many') {
        addElementToBand(band.id, 'table', { xMm: Math.min(xMm, 10), yMm, fieldName: f.name });
      } else {
        addElementToBand(band.id, 'field', {
          xMm,
          yMm,
          fieldName: f.name,
          format: f.type === 'date' ? 'date' : f.type === 'datetime' ? 'datetime' : 'none',
        });
      }
    }
  } catch {
    // Ignore malformed drop payloads
  }
}

// Pointer drag / resize / band-splitter
type InteractionState =
  | { kind: 'move'; bandId: string; elementId: string; startX: number; startY: number; origX: number; origY: number }
  | { kind: 'resize'; bandId: string; elementId: string; handle: ResizeHandle; startX: number; startY: number; origX: number; origY: number; origW: number; origH: number }
  | { kind: 'band-resize'; bandId: string; startY: number; origH: number };

let interaction: InteractionState | null = null;

function startMove(event: PointerEvent, band: ReportBand, el: ReportElement): void {
  if (event.button !== 0) return;
  event.stopPropagation();
  selectElement(band.id, el.id, event.shiftKey);
  if (event.shiftKey) return;
  historyPast.value.push(cloneDesign(props.modelValue));
  if (historyPast.value.length > 50) historyPast.value.shift();
  historyFuture.value = [];
  interaction = {
    kind: 'move',
    bandId: band.id,
    elementId: el.id,
    startX: event.clientX,
    startY: event.clientY,
    origX: el.xMm,
    origY: el.yMm,
  };
  window.addEventListener('pointermove', onPointerMove);
  window.addEventListener('pointerup', onPointerUp);
}

function startResize(event: PointerEvent, band: ReportBand, el: ReportElement, handle: ResizeHandle): void {
  if (event.button !== 0) return;
  event.stopPropagation();
  selectElement(band.id, el.id);
  interaction = {
    kind: 'resize',
    bandId: band.id,
    elementId: el.id,
    handle,
    startX: event.clientX,
    startY: event.clientY,
    origX: el.xMm,
    origY: el.yMm,
    origW: el.wMm,
    origH: el.hMm,
  };
  window.addEventListener('pointermove', onPointerMove);
  window.addEventListener('pointerup', onPointerUp);
}

function startBandResize(event: PointerEvent, band: ReportBand): void {
  if (event.button !== 0) return;
  event.stopPropagation();
  selectBand(band.id);
  interaction = {
    kind: 'band-resize',
    bandId: band.id,
    startY: event.clientY,
    origH: band.heightMm,
  };
  window.addEventListener('pointermove', onPointerMove);
  window.addEventListener('pointerup', onPointerUp);
}

function onPointerMove(event: PointerEvent): void {
  if (!interaction) return;
  const active = interaction;
  if (active.kind === 'band-resize') {
    const dyMm = (event.clientY - active.startY) / scale.value;
    updateBandHeight(active.bandId, active.origH + dyMm);
    return;
  }

  const dxMm = (event.clientX - active.startX) / scale.value;
  const dyMm = (event.clientY - active.startY) / scale.value;

  mutateDesign((draft) => {
    const band = draft.bands.find((b) => b.id === active.bandId);
    const el = band?.elements.find((item) => item.id === active.elementId);
    if (!band || !el) return;

    if (active.kind === 'move') {
      let nextX = Math.min(Math.max(0, active.origX + dxMm), Math.max(0, printableWidthMm.value - el.wMm));
      let nextY = Math.min(Math.max(0, active.origY + dyMm), Math.max(0, band.heightMm - Math.min(el.hMm, 4)));
      const tol = 1.5;
      let guideX: number | null = null;
      let guideY: number | null = null;

      const bandCenterX = printableWidthMm.value / 2;
      if (Math.abs((nextX + el.wMm / 2) - bandCenterX) <= tol) {
        nextX = bandCenterX - el.wMm / 2;
        guideX = bandCenterX;
      }

      for (const sib of band.elements) {
        if (sib.id === el.id) continue;
        if (guideX === null) {
          if (Math.abs(nextX - sib.xMm) <= tol) { nextX = sib.xMm; guideX = sib.xMm; }
          else if (Math.abs((nextX + el.wMm) - (sib.xMm + sib.wMm)) <= tol) { nextX = sib.xMm + sib.wMm - el.wMm; guideX = sib.xMm + sib.wMm; }
          else if (Math.abs((nextX + el.wMm / 2) - (sib.xMm + sib.wMm / 2)) <= tol) { nextX = sib.xMm + sib.wMm / 2 - el.wMm / 2; guideX = sib.xMm + sib.wMm / 2; }
        }
        if (guideY === null) {
          if (Math.abs(nextY - sib.yMm) <= tol) { nextY = sib.yMm; guideY = sib.yMm; }
          else if (Math.abs((nextY + el.hMm) - (sib.yMm + sib.hMm)) <= tol) { nextY = sib.yMm + sib.hMm - el.hMm; guideY = sib.yMm + sib.hMm; }
          else if (Math.abs((nextY + el.hMm / 2) - (sib.yMm + sib.hMm / 2)) <= tol) { nextY = sib.yMm + sib.hMm / 2 - el.hMm / 2; guideY = sib.yMm + sib.hMm / 2; }
        }
      }

      el.xMm = guideX !== null ? Math.round(nextX * 10) / 10 : snap(nextX);
      el.yMm = guideY !== null ? Math.round(nextY * 10) / 10 : snap(nextY);
      activeGuideBandId.value = band.id;
      activeGuideXMm.value = guideX;
      activeGuideYMm.value = guideY;
    } else if (active.kind === 'resize') {
      let x = active.origX;
      let y = active.origY;
      let w = active.origW;
      let h = active.origH;
      const minW = el.type === 'line' ? 10 : 8;
      const minH = el.type === 'line' ? 1 : 5;

      if (active.handle.includes('e')) w = Math.max(minW, active.origW + dxMm);
      if (active.handle.includes('s')) h = Math.max(minH, active.origH + dyMm);
      if (active.handle.includes('w')) {
        const nextW = Math.max(minW, active.origW - dxMm);
        x = active.origX + (active.origW - nextW);
        w = nextW;
      }
      if (active.handle.includes('n')) {
        const nextH = Math.max(minH, active.origH - dyMm);
        y = active.origY + (active.origH - nextH);
        h = nextH;
      }

      el.xMm = snap(Math.max(0, x));
      el.yMm = snap(Math.max(0, y));
      el.wMm = snap(Math.max(minW, Math.min(w, printableWidthMm.value - el.xMm)));
      el.hMm = el.type === 'line' ? 1 : snap(Math.max(minH, h));
    }
  });
}

function onPointerUp(): void {
  interaction = null;
  activeGuideBandId.value = null;
  activeGuideXMm.value = null;
  activeGuideYMm.value = null;
  window.removeEventListener('pointermove', onPointerMove);
  window.removeEventListener('pointerup', onPointerUp);
}

function onKeyDown(event: KeyboardEvent): void {
  const tag = (event.target as HTMLElement | null)?.tagName?.toLowerCase();
  if (tag === 'input' || tag === 'textarea' || tag === 'select') return;
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z') {
    event.preventDefault();
    if (event.shiftKey) redo();
    else undo();
    return;
  }
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'y') {
    event.preventDefault();
    redo();
    return;
  }
  if (!selectedElementIds.value.length) return;
  if (event.key === 'Delete' || event.key === 'Backspace') {
    event.preventDefault();
    deleteSelectedElement();
    return;
  }
  const el = selectedElement.value;
  if (!el) return;
  const step = event.shiftKey ? 5 : 1;
  if (event.key === 'ArrowLeft') {
    event.preventDefault();
    updateElementProp('xMm', Math.max(0, Math.round((el.xMm - step) * 10) / 10));
  } else if (event.key === 'ArrowRight') {
    event.preventDefault();
    updateElementProp('xMm', Math.min(printableWidthMm.value - el.wMm, Math.round((el.xMm + step) * 10) / 10));
  } else if (event.key === 'ArrowUp') {
    event.preventDefault();
    updateElementProp('yMm', Math.max(0, Math.round((el.yMm - step) * 10) / 10));
  } else if (event.key === 'ArrowDown') {
    event.preventDefault();
    updateElementProp('yMm', Math.round((el.yMm + step) * 10) / 10);
  }
}

onMounted(() => {
  window.addEventListener('keydown', onKeyDown);
});

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeyDown);
  window.removeEventListener('pointermove', onPointerMove);
  window.removeEventListener('pointerup', onPointerUp);
});

function updateReportFont(fontFamily: string): void {
  mutateDesign((draft) => {
    draft.fontFamily = fontFamily;
  });
}

const INHERIT_FONT = '__inherit';
const ELEMENT_FONT_OPTIONS = computed(() => [
  // reka-ui SelectItem refuses '' values
  { label: t('rd.inherit'), value: INHERIT_FONT },
  ...REPORT_FONT_OPTIONS,
]);

// ---- Ribbon / canvas helpers
function bandLabel(band: ReportBand): string {
  return t(`rd.b.${band.type}`);
}

const fieldGroups = computed(() => {
  const lines = filteredFields.value.filter((f) => f.type === 'one2many' || f.type === 'many2many');
  const related = filteredFields.value.filter((f) => f.type === 'many2one');
  const basic = filteredFields.value.filter((f) => !lines.includes(f) && !related.includes(f));
  return [
    { key: 'basic', label: t('rd.fg.basic'), icon: 'i-lucide-text-cursor-input', fields: basic },
    { key: 'relation', label: t('rd.fg.relation'), icon: 'i-lucide-link', fields: related },
    { key: 'lines', label: t('rd.fg.lines'), icon: 'i-lucide-table', fields: lines },
  ].filter((g) => g.fields.length);
});

function fieldIcon(type: string): string {
  if (type === 'one2many' || type === 'many2many') return 'i-lucide-table';
  if (type === 'many2one') return 'i-lucide-link';
  if (type === 'date' || type === 'datetime') return 'i-lucide-calendar';
  if (['integer', 'float', 'monetary'].includes(type)) return 'i-lucide-hash';
  if (type === 'boolean') return 'i-lucide-square-check';
  return 'i-lucide-type';
}

function setZoom(value: number): void {
  zoom.value = Math.min(2, Math.max(0.5, Math.round(value * 100) / 100));
}

function zoomStep(direction: 1 | -1): void {
  const next = direction > 0 ? ZOOM_LEVELS.find((z) => z > zoom.value + 0.001) : [...ZOOM_LEVELS].reverse().find((z) => z < zoom.value - 0.001);
  if (next) setZoom(next);
}

function zoomFitWidth(): void {
  const width = canvasEl.value?.clientWidth;
  if (!width) return;
  setZoom((width - 96) / (printableWidthMm.value * PX_PER_MM));
}

function onCanvasWheel(event: WheelEvent): void {
  if (!event.ctrlKey && !event.metaKey) return;
  event.preventDefault();
  zoomStep(event.deltaY < 0 ? 1 : -1);
}

function updateMargin(side: keyof PdfMargins, value: number): void {
  emit('update:margins', { ...props.margins, [side]: Math.min(40, Math.max(0, Number(value) || 0)) });
}

const verticalTicks = (heightMm: number): Array<{ mm: number; major: boolean }> => {
  const ticks: Array<{ mm: number; major: boolean }> = [];
  for (let mm = 0; mm <= heightMm; mm += 5) ticks.push({ mm, major: mm % 10 === 0 });
  return ticks;
};

const statusText = computed(() => {
  const el = selectedElement.value;
  if (el) {
    const n = selectedElementIds.value.length;
    const geo = `X ${el.xMm} · Y ${el.yMm} · ${t('rd.width')} ${el.wMm} · ${t('rd.height')} ${el.hMm} mm`;
    return n > 1 ? `${t('rd.status.selected', { count: n })} — ${geo}` : `${t(`rd.e.${el.type}`)} — ${geo}`;
  }
  if (selectedBand.value) return `${t('rd.band')}: ${bandLabel(selectedBand.value)} — ${selectedBand.value.heightMm} mm`;
  return t('rd.status.none');
});

function elementVisualStyle(el: ReportElement): Record<string, string> {
  const s = el.style;
  const style: Record<string, string> = {
    left: `${el.xMm * scale.value}px`,
    top: `${el.yMm * scale.value}px`,
    width: `${el.wMm * scale.value}px`,
    height: `${Math.max(el.type === 'line' ? 6 : 12, el.hMm * scale.value)}px`,
    ...(s.fontFamily ? { fontFamily: `'${s.fontFamily}', sans-serif` } : {}),
    fontSize: `${s.fontSizePt * zoom.value}pt`,
    fontWeight: s.fontWeight,
    fontStyle: s.fontStyle,
    textAlign: s.textAlign,
    color: s.color,
    backgroundColor: s.backgroundColor,
    padding: `${s.paddingMm * scale.value}px`,
  };
  if (el.type === 'line') {
    style.borderTop = `${Math.max(1, s.borderWidthPx || 1)}px solid ${s.borderColor || '#334155'}`;
  } else if (s.borderWidthPx > 0) {
    style.border = `${s.borderWidthPx}px solid ${s.borderColor || '#cbd5e1'}`;
  }
  return style;
}

function handlePositionClass(handle: ResizeHandle): string {
  const map: Record<ResizeHandle, string> = {
    nw: '-top-1 -left-1 cursor-nwse-resize',
    n: '-top-1 left-1/2 -translate-x-1/2 cursor-ns-resize',
    ne: '-top-1 -right-1 cursor-nesw-resize',
    e: 'top-1/2 -right-1 -translate-y-1/2 cursor-ew-resize',
    se: '-bottom-1 -right-1 cursor-nwse-resize',
    s: '-bottom-1 left-1/2 -translate-x-1/2 cursor-ns-resize',
    sw: '-bottom-1 -left-1 cursor-nesw-resize',
    w: 'top-1/2 -left-1 -translate-y-1/2 cursor-ew-resize',
  };
  return map[handle];
}

function elementBadgeLabel(el: ReportElement): string {
  if (el.type === 'label') return el.text || t('rd.e.label');
  if (el.type === 'field') return `{{ ${el.fieldName || 'field'} }}`;
  if (el.type === 'table') return `Table: ${el.fieldName || 'line_ids'}`;
  if (el.type === 'page_info') return `${el.text || 'Page'} 1 / N`;
  return el.type;
}
</script>

<template>
  <div
    data-testid="report-designer"
    class="flex flex-col h-[calc(100vh-5.5rem)] min-h-[640px] border border-default rounded-lg overflow-hidden bg-muted"
  >
    <!-- ===== Ribbon ===== -->
    <div class="bg-default border-b border-default shrink-0">
      <div class="flex items-center justify-between gap-2 px-2">
        <div class="flex items-end gap-0.5" role="tablist">
          <button
            v-for="tab in RIBBON_TABS"
            :key="tab"
            type="button"
            role="tab"
            :aria-selected="ribbonTab === tab"
            :data-testid="`rd-ribbon-${tab}`"
            class="px-3 pt-2 pb-1.5 text-xs font-medium border-b-2 transition-colors"
            :class="ribbonTab === tab ? 'border-primary text-primary' : 'border-transparent text-muted hover:text-default'"
            @click="ribbonTab = tab"
          >
            {{ t(`rd.ribbon.${tab}`) }}
          </button>
        </div>
        <div class="flex items-center gap-1.5 py-1">
          <USelect
            v-if="sampleOptions.length"
            :model-value="selectedSampleId"
            :items="sampleOptions"
            value-key="value"
            label-key="label"
            size="xs"
            :placeholder="t('rd.sample')"
            class="w-48"
            @update:model-value="emit('update:selectedSampleId', $event as number | undefined)"
          />
          <UButton size="xs" color="neutral" variant="ghost" icon="i-lucide-file-plus" :loading="creatingSample" :title="t('rd.newSample')" @click="emit('createSample')" />
        </div>
      </div>

      <div class="flex items-stretch gap-0 px-2 pb-1 min-h-[68px] overflow-x-auto">
        <!-- HOME -->
        <template v-if="ribbonTab === 'home'">
          <div class="rd-group">
            <div class="flex items-center gap-1">
              <UButton size="sm" color="neutral" variant="ghost" icon="i-lucide-undo-2" :disabled="!canUndo" :title="t('rd.undo')" @click="undo" />
              <UButton size="sm" color="neutral" variant="ghost" icon="i-lucide-redo-2" :disabled="!canRedo" :title="t('rd.redo')" @click="redo" />
            </div>
            <span class="rd-caption">{{ t('rd.grp.history') }}</span>
          </div>
          <div class="rd-group">
            <div class="flex items-center gap-1">
              <USelect
                :model-value="selectedElement ? (selectedElement.style.fontFamily || INHERIT_FONT) : (modelValue.fontFamily || 'Sarabun')"
                :items="selectedElement ? ELEMENT_FONT_OPTIONS : REPORT_FONT_OPTIONS"
                value-key="value"
                label-key="label"
                size="xs"
                class="w-40"
                @update:model-value="selectedElement ? updateElementStyle('fontFamily', String($event) === INHERIT_FONT ? undefined : String($event)) : updateReportFont(String($event))"
              />
              <UInput
                type="number"
                size="xs"
                class="w-16"
                :disabled="!selectedElement"
                :model-value="selectedElement?.style.fontSizePt"
                @update:model-value="updateElementStyle('fontSizePt', Math.max(6, Number($event) || 10))"
              />
            </div>
            <div class="flex items-center gap-1">
              <UButton
                size="xs"
                :disabled="!selectedElement"
                :color="selectedElement?.style.fontWeight === 'bold' ? 'primary' : 'neutral'"
                :variant="selectedElement?.style.fontWeight === 'bold' ? 'soft' : 'ghost'"
                icon="i-lucide-bold"
                :title="t('rd.bold')"
                @click="updateElementStyle('fontWeight', selectedElement?.style.fontWeight === 'bold' ? 'normal' : 'bold')"
              />
              <UButton
                size="xs"
                :disabled="!selectedElement"
                :color="selectedElement?.style.fontStyle === 'italic' ? 'primary' : 'neutral'"
                :variant="selectedElement?.style.fontStyle === 'italic' ? 'soft' : 'ghost'"
                icon="i-lucide-italic"
                :title="t('rd.italic')"
                @click="updateElementStyle('fontStyle', selectedElement?.style.fontStyle === 'italic' ? 'normal' : 'italic')"
              />
              <label class="relative" :title="t('rd.color')">
                <UIcon name="i-lucide-baseline" class="w-4 h-4" :style="{ color: selectedElement?.style.color }" />
                <input
                  type="color"
                  class="absolute inset-0 opacity-0 cursor-pointer"
                  :disabled="!selectedElement"
                  :value="selectedElement?.style.color || '#000000'"
                  @input="updateElementStyle('color', ($event.target as HTMLInputElement).value)"
                />
              </label>
            </div>
            <span class="rd-caption">{{ t('rd.grp.font') }}</span>
          </div>
          <div class="rd-group">
            <div class="flex items-center gap-1">
              <UButton
                v-for="opt in ALIGN_OPTIONS"
                :key="opt.value"
                size="xs"
                :disabled="!selectedElement"
                :color="selectedElement?.style.textAlign === opt.value ? 'primary' : 'neutral'"
                :variant="selectedElement?.style.textAlign === opt.value ? 'soft' : 'ghost'"
                :icon="opt.icon"
                @click="updateElementStyle('textAlign', opt.value)"
              />
            </div>
            <span class="rd-caption">{{ t('rd.grp.paragraph') }}</span>
          </div>
          <div class="rd-group">
            <USelect
              :items="PRESET_OPTIONS"
              value-key="value"
              label-key="label"
              size="xs"
              :placeholder="t('rd.presets')"
              class="w-44"
              @update:model-value="applyPreset($event as ThaiPresetId)"
            />
            <span class="rd-caption">{{ t('rd.grp.template') }}</span>
          </div>
        </template>

        <!-- INSERT -->
        <template v-else-if="ribbonTab === 'insert'">
          <div class="rd-group">
            <div class="flex items-stretch gap-0.5">
              <button
                v-for="item in toolboxItems"
                :key="item.type"
                type="button"
                draggable="true"
                class="rd-big-btn"
                :data-testid="`rd-insert-${item.type}`"
                @dragstart="onToolboxDragStart($event, item.type)"
                @click="selectedBand && addElementToBand(selectedBand.id, item.type)"
              >
                <UIcon :name="item.icon" class="w-5 h-5 text-primary" />
                <span>{{ item.label }}</span>
              </button>
            </div>
            <span class="rd-caption">{{ t('rd.grp.elements') }}</span>
          </div>
          <div class="rd-group">
            <button type="button" class="rd-big-btn" :class="hasVisibleGroupBands ? 'bg-primary/10 text-primary' : ''" @click="toggleGroupBands">
              <UIcon name="i-lucide-layers" class="w-5 h-5 text-primary" />
              <span>{{ t('rd.groupBands') }}</span>
            </button>
            <span class="rd-caption">{{ t('rd.grp.bands') }}</span>
          </div>
        </template>

        <!-- PAGE -->
        <template v-else-if="ribbonTab === 'page'">
          <div class="rd-group">
            <div class="flex items-center gap-1">
              <USelect
                :model-value="paperSize"
                :items="PAPER_SIZES"
                value-key="value"
                label-key="label"
                size="xs"
                class="w-24"
                @update:model-value="emit('update:paperSize', $event as PaperSize)"
              />
              <UButton
                size="xs"
                :color="!landscape ? 'primary' : 'neutral'"
                :variant="!landscape ? 'soft' : 'ghost'"
                icon="i-lucide-rectangle-vertical"
                :label="t('rd.portrait')"
                @click="emit('update:landscape', false)"
              />
              <UButton
                size="xs"
                :color="landscape ? 'primary' : 'neutral'"
                :variant="landscape ? 'soft' : 'ghost'"
                icon="i-lucide-rectangle-horizontal"
                :label="t('rd.landscape')"
                @click="emit('update:landscape', true)"
              />
            </div>
            <span class="rd-caption">{{ t('rd.grp.paper') }}</span>
          </div>
          <div class="rd-group">
            <div class="flex items-center gap-1.5">
              <label v-for="side in (['top', 'right', 'bottom', 'left'] as const)" :key="side" class="flex items-center gap-1 text-[11px] text-muted">
                {{ t(`rd.${side}`) }}
                <UInput
                  type="number"
                  size="xs"
                  class="w-14"
                  :model-value="margins[side]"
                  @update:model-value="updateMargin(side, Number($event))"
                />
              </label>
            </div>
            <span class="rd-caption">{{ t('rd.grp.margins') }}</span>
          </div>
          <div class="rd-group">
            <USelect
              :model-value="modelValue.fontFamily || 'Sarabun'"
              :items="REPORT_FONT_OPTIONS"
              value-key="value"
              label-key="label"
              size="xs"
              class="w-40"
              @update:model-value="updateReportFont(String($event))"
            />
            <span class="rd-caption">{{ t('rd.grp.document') }}</span>
          </div>
        </template>

        <!-- ARRANGE -->
        <template v-else-if="ribbonTab === 'arrange'">
          <div class="rd-group">
            <div class="flex items-center gap-0.5">
              <UButton size="sm" color="neutral" variant="ghost" icon="i-lucide-align-horizontal-justify-start" :disabled="selectedElementIds.length < 2" :title="t('rd.alignLeft')" @click="alignSelected('left')" />
              <UButton size="sm" color="neutral" variant="ghost" icon="i-lucide-align-horizontal-justify-center" :disabled="selectedElementIds.length < 2" :title="t('rd.alignCenter')" @click="alignSelected('center')" />
              <UButton size="sm" color="neutral" variant="ghost" icon="i-lucide-align-horizontal-justify-end" :disabled="selectedElementIds.length < 2" :title="t('rd.alignRight')" @click="alignSelected('right')" />
              <div class="h-5 w-px bg-(--ui-border) mx-1" />
              <UButton size="sm" color="neutral" variant="ghost" icon="i-lucide-align-vertical-justify-start" :disabled="selectedElementIds.length < 2" :title="t('rd.alignTop')" @click="alignSelected('top')" />
              <UButton size="sm" color="neutral" variant="ghost" icon="i-lucide-align-vertical-justify-center" :disabled="selectedElementIds.length < 2" :title="t('rd.alignMiddle')" @click="alignSelected('middle')" />
              <UButton size="sm" color="neutral" variant="ghost" icon="i-lucide-align-vertical-justify-end" :disabled="selectedElementIds.length < 2" :title="t('rd.alignBottom')" @click="alignSelected('bottom')" />
            </div>
            <span class="rd-caption">{{ selectedElementIds.length < 2 ? t('rd.alignHint') : t('rd.grp.align') }}</span>
          </div>
          <div class="rd-group">
            <UButton
              size="xs"
              :color="snapToGrid ? 'primary' : 'neutral'"
              :variant="snapToGrid ? 'soft' : 'ghost'"
              icon="i-lucide-grid-3x3"
              :label="t('rd.snap')"
              @click="snapToGrid = !snapToGrid"
            />
            <span class="rd-caption">{{ t('rd.grp.grid') }}</span>
          </div>
        </template>

        <!-- VIEW -->
        <template v-else>
          <div class="rd-group">
            <div class="flex items-center gap-1">
              <UButton size="xs" color="neutral" variant="ghost" icon="i-lucide-zoom-out" :disabled="zoom <= 0.5" @click="zoomStep(-1)" />
              <USelect v-model="zoom" :items="ZOOM_OPTIONS" value-key="value" label-key="label" size="xs" class="w-24" />
              <UButton size="xs" color="neutral" variant="ghost" icon="i-lucide-zoom-in" :disabled="zoom >= 2" @click="zoomStep(1)" />
              <UButton size="xs" color="neutral" variant="ghost" icon="i-lucide-move-horizontal" :label="t('rd.fitWidth')" @click="zoomFitWidth" />
            </div>
            <span class="rd-caption">{{ t('rd.grp.zoom') }}</span>
          </div>
          <div class="rd-group">
            <div class="flex items-center gap-3">
              <UCheckbox v-model="showRulers" :label="t('rd.rulers')" />
              <UCheckbox v-model="snapToGrid" :label="t('rd.snap')" />
            </div>
            <span class="rd-caption">{{ t('rd.grp.show') }}</span>
          </div>
        </template>
      </div>
    </div>

    <!-- ===== Body: left panel / canvas / right panel ===== -->
    <div class="flex flex-1 min-h-0">
      <!-- Left: Toolbox / Field List -->
      <aside class="w-56 shrink-0 border-r border-default bg-default flex flex-col min-h-0">
        <div class="grid grid-cols-2 border-b border-default">
          <button
            v-for="tab in (['toolbox', 'fields'] as const)"
            :key="tab"
            type="button"
            class="py-2 text-xs font-medium border-b-2 transition-colors"
            :class="leftTab === tab ? 'border-primary text-primary' : 'border-transparent text-muted hover:text-default'"
            @click="leftTab = tab"
          >
            {{ tab === 'toolbox' ? t('rd.toolbox') : t('rd.fieldList') }}
          </button>
        </div>

        <div v-if="leftTab === 'toolbox'" class="p-2 overflow-y-auto flex-1">
          <p class="px-1 pb-2 text-[11px] text-muted">{{ t('rd.dragHint') }}</p>
          <div class="grid grid-cols-2 gap-1.5">
            <button
              v-for="item in toolboxItems"
              :key="item.type"
              type="button"
              draggable="true"
              class="flex flex-col items-center gap-1 px-1 py-2.5 rounded-md border border-default hover:border-primary hover:bg-primary/5 text-center cursor-grab active:cursor-grabbing transition-colors"
              @dragstart="onToolboxDragStart($event, item.type)"
              @click="selectedBand && addElementToBand(selectedBand.id, item.type)"
            >
              <UIcon :name="item.icon" class="w-5 h-5 text-primary" />
              <span class="text-[11px] leading-tight">{{ item.label }}</span>
            </button>
          </div>
        </div>

        <div v-else class="p-2 flex flex-col gap-2 flex-1 min-h-0">
          <UInput v-model="fieldSearch" size="xs" icon="i-lucide-search" :placeholder="t('rd.searchFields')" />
          <div class="overflow-y-auto flex-1 space-y-2">
            <details v-for="group in fieldGroups" :key="group.key" open class="group/fg">
              <summary class="flex items-center gap-1.5 px-1 py-1 text-[11px] font-semibold text-muted uppercase tracking-wide cursor-pointer select-none list-none">
                <UIcon name="i-lucide-chevron-right" class="w-3 h-3 transition-transform group-open/fg:rotate-90" />
                <UIcon :name="group.icon" class="w-3.5 h-3.5" />
                {{ group.label }}
                <span class="ml-auto font-mono font-normal">{{ group.fields.length }}</span>
              </summary>
              <button
                v-for="field in group.fields"
                :key="field.name"
                type="button"
                draggable="true"
                class="w-full flex items-center gap-2 pl-5 pr-1.5 py-1 rounded hover:bg-primary/5 text-left cursor-grab active:cursor-grabbing"
                :title="field.name"
                @dragstart="onFieldDragStart($event, field)"
                @click="addFieldToActiveBand(field)"
              >
                <UIcon :name="fieldIcon(field.type)" class="w-3.5 h-3.5 text-muted shrink-0" />
                <span class="min-w-0">
                  <span class="block text-xs truncate">{{ field.label }}</span>
                  <span class="block text-[10px] font-mono text-dimmed truncate">{{ field.name }}</span>
                </span>
              </button>
            </details>
            <p v-if="!fieldGroups.length" class="text-xs text-dimmed text-center py-4">{{ t('rd.noFields') }}</p>
          </div>
        </div>
      </aside>

      <!-- Center: design surface -->
      <main ref="canvasEl" class="flex-1 overflow-auto p-8 bg-muted" @wheel="onCanvasWheel">
        <div class="mx-auto" :style="{ width: `${canvasWidthPx + (showRulers ? 24 : 0)}px` }">
          <!-- Horizontal ruler -->
          <div v-if="showRulers" class="flex">
            <div class="w-6 shrink-0" />
            <div class="relative h-6 bg-default border border-default border-b-0 select-none overflow-hidden" :style="{ width: `${canvasWidthPx}px` }">
              <div
                v-for="tick in rulerTicks"
                :key="tick.mm"
                class="absolute bottom-0 border-l border-(--ui-border-accented)"
                :style="{ left: `${tick.leftPx}px`, height: tick.major ? '10px' : '5px' }"
              >
                <span v-if="tick.major" class="absolute -top-3.5 left-0.5 text-[9px] text-dimmed font-mono">{{ tick.mm }}</span>
              </div>
            </div>
          </div>

          <!-- Sheet -->
          <div
            class="bg-white text-black shadow-lg ring-1 ring-black/10"
            :class="showRulers ? 'ml-6' : ''"
            :style="{ width: `${canvasWidthPx}px`, fontFamily: `'${modelValue.fontFamily || 'Sarabun'}', sans-serif` }"
          >
            <div v-for="band in modelValue.bands" :key="band.id" :data-band="band.type" class="relative">
              <!-- Band caption bar -->
              <div
                class="flex items-center justify-between pl-2 pr-1 h-5 text-[10px] select-none cursor-pointer border-y transition-colors"
                :class="selectedBand?.id === band.id && !selectedElementId
                  ? 'bg-primary-100 border-primary-300 text-primary-900 font-semibold'
                  : 'bg-slate-100 border-slate-200 text-slate-600 hover:bg-slate-200/70'"
                @click="selectBand(band.id)"
              >
                <span class="flex items-center gap-1.5">
                  <UIcon :name="band.visible ? 'i-lucide-chevron-down' : 'i-lucide-chevron-right'" class="w-3 h-3" />
                  {{ bandLabel(band) }}
                  <span v-if="band.groupByField" class="font-mono text-slate-400">({{ band.groupByField }})</span>
                </span>
                <span class="flex items-center gap-1.5">
                  <span class="font-mono text-slate-400">{{ band.heightMm }} mm</span>
                  <button
                    type="button"
                    class="p-0.5 rounded hover:bg-white/80"
                    :title="band.visible ? t('rd.hide') : t('rd.show')"
                    @click.stop="toggleBandVisible(band.id)"
                  >
                    <UIcon :name="band.visible ? 'i-lucide-eye' : 'i-lucide-eye-off'" class="w-3 h-3" />
                  </button>
                </span>
              </div>

              <!-- Vertical ruler for this band -->
              <div
                v-if="showRulers && band.visible"
                class="absolute -left-6 w-6 bg-default border border-default border-r-0 overflow-hidden select-none"
                :style="{ top: '20px', height: `${band.heightMm * scale}px` }"
              >
                <div
                  v-for="tick in verticalTicks(band.heightMm)"
                  :key="tick.mm"
                  class="absolute right-0 border-t border-(--ui-border-accented)"
                  :style="{ top: `${tick.mm * scale}px`, width: tick.major ? '10px' : '5px' }"
                >
                  <span v-if="tick.major && tick.mm > 0" class="absolute -left-3.5 -top-1.5 text-[9px] text-dimmed font-mono">{{ tick.mm }}</span>
                </div>
              </div>

              <!-- Drop surface -->
              <div
                v-if="band.visible"
                class="relative overflow-hidden transition-colors"
                :class="dragOverBandId === band.id ? 'bg-primary-50 ring-2 ring-inset ring-primary-400' : 'bg-white'"
                :style="{
                  height: `${band.heightMm * scale}px`,
                  backgroundImage: snapToGrid ? 'radial-gradient(circle, #cbd5e1 0.75px, transparent 0.75px)' : 'none',
                  backgroundSize: `${GRID_MM * scale}px ${GRID_MM * scale}px`,
                }"
                @dragover="onBandDragOver($event, band.id)"
                @dragleave="onBandDragLeave(band.id)"
                @drop="onBandDrop($event, band)"
                @pointerdown="selectBand(band.id)"
              >
                <div
                  v-if="activeGuideBandId === band.id && activeGuideXMm !== null"
                  class="absolute top-0 bottom-0 border-l border-dashed border-pink-500 pointer-events-none z-30"
                  :style="{ left: `${activeGuideXMm * scale}px` }"
                />
                <div
                  v-if="activeGuideBandId === band.id && activeGuideYMm !== null"
                  class="absolute left-0 right-0 border-t border-dashed border-pink-500 pointer-events-none z-30"
                  :style="{ top: `${activeGuideYMm * scale}px` }"
                />
                <div
                  v-for="el in band.elements"
                  :key="el.id"
                  :data-element="el.type"
                  class="absolute select-none cursor-move"
                  :class="fieldErrors[el.id] ? 'ring-2 ring-red-500 z-20' : (selectedElementIds.includes(el.id) ? 'ring-2 ring-primary-500 z-20' : 'hover:ring-1 hover:ring-primary-300 z-10')"
                  :title="fieldErrors[el.id] || ''"
                  :style="elementVisualStyle(el)"
                  @pointerdown="startMove($event, band, el)"
                >
                  <div v-if="el.type === 'label'" class="w-full h-full overflow-hidden whitespace-pre-wrap">{{ el.text }}</div>
                  <div
                    v-else-if="el.type === 'field'"
                    class="w-full h-full overflow-hidden font-mono text-primary-700 bg-primary-50/60 border border-dashed border-primary-300 px-1 flex items-center"
                  >
                    {{ el.fieldName ? `[${el.fieldName}]` : `[${t('rd.field')}]` }}
                  </div>
                  <div
                    v-else-if="el.type === 'summary'"
                    class="w-full h-full overflow-hidden font-mono font-semibold text-emerald-700 bg-emerald-50/70 border border-dashed border-emerald-400 px-1 flex items-center justify-end"
                  >
                    {{ el.summaryFn === 'count' ? `COUNT(${el.fieldName || 'line_ids'})` : `SUM(${el.fieldName || 'amount_total'})` }}
                  </div>
                  <div v-else-if="el.type === 'table'" class="w-full h-full overflow-hidden bg-white border border-slate-300 flex flex-col">
                    <div class="flex bg-slate-100 border-b border-slate-300 text-[9px] font-semibold">
                      <div
                        v-for="col in el.columns ?? []"
                        :key="col.id"
                        class="px-1 py-0.5 truncate border-r border-slate-200 last:border-r-0"
                        :style="{ width: `${col.widthPct}%`, textAlign: col.align }"
                      >
                        {{ col.header }}
                      </div>
                    </div>
                    <div class="flex text-[9px] font-mono text-slate-500">
                      <div
                        v-for="col in el.columns ?? []"
                        :key="col.id"
                        class="px-1 py-1 truncate border-r border-slate-100 last:border-r-0"
                        :style="{ width: `${col.widthPct}%`, textAlign: col.align }"
                      >
                        [{{ col.field }}]
                      </div>
                    </div>
                    <div class="mt-auto px-1 py-0.5 text-[8px] text-primary-600 bg-primary-50/50 border-t border-slate-200">
                      ↻ {{ el.fieldName || 'line_ids' }}
                    </div>
                  </div>
                  <div v-else-if="el.type === 'page_info'" class="w-full h-full overflow-hidden flex items-center justify-end text-slate-500">
                    {{ el.text || t('rd.e.page_info') }} 1 / N
                  </div>
                  <template v-else-if="el.type === 'image' || el.type === 'qrcode'">
                    <img v-if="el.imageDataUrl" :src="el.imageDataUrl" :alt="el.type" class="w-full h-full object-contain pointer-events-none" />
                    <div v-else class="w-full h-full flex items-center justify-center border border-dashed border-slate-300 bg-slate-50 text-[10px] text-slate-400">
                      {{ t(`rd.e.${el.type}`) }}
                    </div>
                  </template>

                  <template v-if="selectedElementId === el.id">
                    <span
                      v-for="handle in RESIZE_HANDLES"
                      :key="handle"
                      class="absolute w-2 h-2 bg-white border border-primary-600 rounded-[1px]"
                      :class="handlePositionClass(handle)"
                      @pointerdown.stop="startResize($event, band, el, handle)"
                    />
                  </template>
                </div>
              </div>

              <!-- Band height splitter -->
              <div
                v-if="band.visible"
                class="h-1.5 -mb-0.5 relative z-10 bg-transparent hover:bg-primary-300/70 cursor-ns-resize transition-colors"
                :title="t('rd.resizeBand')"
                @pointerdown="startBandResize($event, band)"
              />
            </div>
          </div>
        </div>
      </main>

      <!-- Right: Report Explorer + Property Grid -->
      <aside class="w-72 shrink-0 border-l border-default bg-default flex flex-col min-h-0">
        <!-- Explorer -->
        <div class="border-b border-default flex flex-col" :class="explorerOpen ? 'max-h-[40%]' : ''">
          <button
            type="button"
            class="flex items-center gap-1.5 px-3 py-2 text-xs font-semibold text-left hover:bg-elevated"
            @click="explorerOpen = !explorerOpen"
          >
            <UIcon :name="explorerOpen ? 'i-lucide-chevron-down' : 'i-lucide-chevron-right'" class="w-3.5 h-3.5" />
            <UIcon name="i-lucide-list-tree" class="w-3.5 h-3.5 text-primary" />
            {{ t('rd.explorer') }}
          </button>
          <div v-if="explorerOpen" class="overflow-y-auto px-2 pb-2 space-y-0.5 text-xs" data-testid="rd-explorer">
            <div v-for="band in modelValue.bands" :key="band.id">
              <button
                type="button"
                class="w-full flex items-center gap-1.5 px-1.5 py-1 rounded text-left"
                :class="[
                  selectedBand?.id === band.id && !selectedElementId ? 'bg-primary/10 text-primary font-medium' : 'hover:bg-elevated',
                  band.visible ? '' : 'opacity-50',
                ]"
                @click="selectBand(band.id)"
              >
                <UIcon name="i-lucide-rows-3" class="w-3.5 h-3.5 shrink-0" />
                <span class="truncate">{{ bandLabel(band) }}</span>
                <span class="ml-auto text-[10px] text-dimmed font-mono">{{ band.elements.length }}</span>
              </button>
              <button
                v-for="el in band.elements"
                :key="el.id"
                type="button"
                class="w-full flex items-center gap-1.5 pl-6 pr-1.5 py-0.5 rounded text-left"
                :class="selectedElementIds.includes(el.id) ? 'bg-primary/10 text-primary font-medium' : 'text-muted hover:bg-elevated'"
                @click="selectElement(band.id, el.id, $event.shiftKey)"
              >
                <UIcon :name="TOOLBOX_ICONS.find((i) => i.type === el.type)?.icon || 'i-lucide-square'" class="w-3 h-3 shrink-0" />
                <span class="truncate">{{ elementBadgeLabel(el) }}</span>
                <UIcon v-if="fieldErrors[el.id]" name="i-lucide-alert-triangle" class="w-3 h-3 ml-auto text-error shrink-0" />
              </button>
            </div>
          </div>
        </div>

        <!-- Property grid -->
        <div class="flex items-center justify-between px-3 py-2 border-b border-default">
          <span class="flex items-center gap-1.5 text-xs font-semibold">
            <UIcon name="i-lucide-sliders-horizontal" class="w-3.5 h-3.5 text-primary" />
            {{ t('rd.properties') }}
          </span>
          <UButton
            v-if="selectedElement"
            size="xs"
            color="error"
            variant="ghost"
            icon="i-lucide-trash-2"
            :label="t('rd.delete')"
            @click="deleteSelectedElement"
          />
        </div>
        <div class="flex-1 overflow-y-auto text-xs" data-testid="rd-properties">
          <template v-if="selectedElement">
            <div class="px-3 py-1.5 bg-elevated/60 text-[11px] font-medium text-muted">
              {{ t(`rd.e.${selectedElement.type}`) }}
            </div>

            <details open class="rd-section">
              <summary>{{ t('rd.pg.layout') }}</summary>
              <div class="rd-grid">
                <span>X</span>
                <UInput type="number" size="xs" :model-value="selectedElement.xMm" @update:model-value="updateElementProp('xMm', Number($event) || 0)" />
                <span>Y</span>
                <UInput type="number" size="xs" :model-value="selectedElement.yMm" @update:model-value="updateElementProp('yMm', Number($event) || 0)" />
                <span>{{ t('rd.width') }}</span>
                <UInput type="number" size="xs" :model-value="selectedElement.wMm" @update:model-value="updateElementProp('wMm', Math.max(4, Number($event) || 4))" />
                <span>{{ t('rd.height') }}</span>
                <UInput type="number" size="xs" :model-value="selectedElement.hMm" @update:model-value="updateElementProp('hMm', Math.max(1, Number($event) || 1))" />
              </div>
            </details>

            <details v-if="selectedElement.type === 'label' || selectedElement.type === 'page_info'" open class="rd-section">
              <summary>{{ t('rd.pg.text') }}</summary>
              <div class="px-3 pb-2">
                <UTextarea :model-value="selectedElement.text ?? ''" :rows="2" size="xs" class="w-full" @update:model-value="updateElementProp('text', String($event))" />
              </div>
            </details>

            <details v-if="selectedElement.type === 'field' || selectedElement.type === 'summary'" open class="rd-section">
              <summary>{{ t('rd.pg.data') }}</summary>
              <div class="rd-grid">
                <template v-if="selectedElement.type === 'summary'">
                  <span>{{ t('rd.function') }}</span>
                  <USelect
                    size="xs"
                    :model-value="selectedElement.summaryFn ?? 'sum'"
                    :items="summaryOptions"
                    value-key="value"
                    label-key="label"
                    @update:model-value="updateElementProp('summaryFn', $event as 'sum' | 'count')"
                  />
                </template>
                <span>{{ t('rd.field') }}</span>
                <USelectMenu
                  size="xs"
                  :model-value="selectedElement.fieldName"
                  :items="allFieldOptions"
                  value-key="value"
                  label-key="label"
                  :placeholder="t('rd.pickField')"
                  @update:model-value="updateElementProp('fieldName', String($event ?? ''))"
                />
                <template v-if="selectedElement.type === 'field'">
                  <span>{{ t('rd.format') }}</span>
                  <USelect
                    size="xs"
                    :model-value="selectedElement.format ?? 'none'"
                    :items="formatOptions"
                    value-key="value"
                    label-key="label"
                    @update:model-value="updateElementProp('format', $event as FieldFormat)"
                  />
                </template>
              </div>
              <p v-if="fieldErrors[selectedElement.id]" class="px-3 pb-2 text-[11px] text-error">{{ fieldErrors[selectedElement.id] }}</p>
            </details>

            <details v-if="selectedElement.type === 'table'" open class="rd-section">
              <summary>{{ t('rd.pg.table') }}</summary>
              <div class="rd-grid">
                <span>{{ t('rd.relation') }}</span>
                <USelectMenu
                  size="xs"
                  :model-value="selectedElement.fieldName"
                  :items="relationFieldOptions"
                  value-key="value"
                  label-key="label"
                  :placeholder="t('rd.pickField')"
                  @update:model-value="updateElementProp('fieldName', String($event ?? ''))"
                />
              </div>
              <p v-if="fieldErrors[selectedElement.id]" class="px-3 pb-1 text-[11px] text-error">{{ fieldErrors[selectedElement.id] }}</p>
              <div class="px-3 pb-2 space-y-1.5">
                <div v-for="col in selectedElement.columns ?? []" :key="col.id" class="p-1.5 rounded border border-default space-y-1">
                  <div class="flex items-center gap-1">
                    <UInput size="xs" class="flex-1" :placeholder="t('rd.header')" :model-value="col.header" @update:model-value="updateTableColumn(col.id, 'header', String($event))" />
                    <UButton size="xs" color="error" variant="ghost" icon="i-lucide-x" @click="removeTableColumn(col.id)" />
                  </div>
                  <div class="grid grid-cols-[1fr_4rem] gap-1">
                    <UInput size="xs" placeholder="field" :model-value="col.field" @update:model-value="updateTableColumn(col.id, 'field', String($event))" />
                    <UInput size="xs" type="number" placeholder="%" :model-value="col.widthPct" @update:model-value="updateTableColumn(col.id, 'widthPct', Math.max(5, Number($event) || 10))" />
                  </div>
                </div>
                <UButton size="xs" variant="soft" icon="i-lucide-plus" block :label="t('rd.addColumn')" @click="addTableColumn" />
              </div>
            </details>

            <details v-if="selectedElement.type === 'image'" open class="rd-section">
              <summary>{{ t('rd.pg.image') }}</summary>
              <div class="px-3 pb-2 space-y-1.5">
                <input
                  type="file"
                  accept="image/png,image/jpeg,image/webp"
                  class="block w-full text-[11px] text-muted file:mr-2 file:py-1 file:px-2 file:rounded file:border-0 file:text-[11px] file:bg-primary/10 file:text-primary"
                  @change="onImageFileSelected"
                />
                <UButton v-if="selectedElement.imageDataUrl" size="xs" color="neutral" variant="outline" :label="t('rd.clearImage')" @click="updateElementProp('imageDataUrl', '')" />
              </div>
            </details>

            <details v-if="selectedElement.type === 'qrcode'" open class="rd-section">
              <summary>{{ t('rd.pg.qr') }}</summary>
              <div class="px-3 pb-2">
                <UInput size="xs" class="w-full" placeholder="https://… / PromptPay" :model-value="selectedElement.qrValue ?? ''" @update:model-value="onQrValueChanged(String($event))" />
              </div>
            </details>

            <details v-if="selectedElement.type !== 'line' && selectedElement.type !== 'box'" open class="rd-section">
              <summary>{{ t('rd.pg.font') }}</summary>
              <div class="rd-grid">
                <span>{{ t('rd.fontFamily') }}</span>
                <USelect
                  size="xs"
                  :model-value="selectedElement.style.fontFamily || INHERIT_FONT"
                  :items="ELEMENT_FONT_OPTIONS"
                  value-key="value"
                  label-key="label"
                  @update:model-value="updateElementStyle('fontFamily', String($event) === INHERIT_FONT ? undefined : String($event))"
                />
                <span>{{ t('rd.fontSize') }}</span>
                <UInput type="number" size="xs" :model-value="selectedElement.style.fontSizePt" @update:model-value="updateElementStyle('fontSizePt', Math.max(6, Number($event) || 10))" />
                <span>{{ t('rd.color') }}</span>
                <input type="color" class="rd-color" :value="selectedElement.style.color" @input="updateElementStyle('color', ($event.target as HTMLInputElement).value)" />
              </div>
            </details>

            <details open class="rd-section">
              <summary>{{ t('rd.pg.appearance') }}</summary>
              <div class="rd-grid">
                <span>{{ t('rd.border') }}</span>
                <UInput type="number" size="xs" :model-value="selectedElement.style.borderWidthPx" @update:model-value="updateElementStyle('borderWidthPx', Math.max(0, Number($event) || 0))" />
                <span>{{ t('rd.borderColor') }}</span>
                <input type="color" class="rd-color" :value="selectedElement.style.borderColor" @input="updateElementStyle('borderColor', ($event.target as HTMLInputElement).value)" />
                <template v-if="selectedElement.type !== 'line'">
                  <span>{{ t('rd.padding') }}</span>
                  <UInput type="number" size="xs" :model-value="selectedElement.style.paddingMm" @update:model-value="updateElementStyle('paddingMm', Math.max(0, Number($event) || 0))" />
                  <span>{{ t('rd.background') }}</span>
                  <input
                    type="color"
                    class="rd-color"
                    :value="selectedElement.style.backgroundColor === 'transparent' ? '#ffffff' : selectedElement.style.backgroundColor"
                    @input="updateElementStyle('backgroundColor', ($event.target as HTMLInputElement).value)"
                  />
                </template>
              </div>
            </details>

            <details open class="rd-section">
              <summary>{{ t('rd.pg.behavior') }}</summary>
              <div class="px-3 pb-2 space-y-1">
                <span class="text-[11px] text-muted">{{ t('rd.visibleIf') }}</span>
                <UInput
                  size="xs"
                  class="w-full font-mono"
                  :placeholder="t('rd.visibleIfHint')"
                  :model-value="selectedElement.visibleIf ?? ''"
                  @update:model-value="updateElementProp('visibleIf', String($event))"
                />
              </div>
            </details>
          </template>

          <template v-else-if="selectedBand">
            <div class="px-3 py-1.5 bg-elevated/60 text-[11px] font-medium text-muted">
              {{ t('rd.band') }}: {{ bandLabel(selectedBand) }}
            </div>
            <details open class="rd-section">
              <summary>{{ t('rd.pg.layout') }}</summary>
              <div class="rd-grid">
                <span>{{ t('rd.bandHeight') }}</span>
                <UInput type="number" size="xs" :model-value="selectedBand.heightMm" @update:model-value="updateBandHeight(selectedBand.id, Number($event) || 20)" />
              </div>
            </details>
            <details open class="rd-section">
              <summary>{{ t('rd.pg.behavior') }}</summary>
              <div class="px-3 pb-2 space-y-2">
                <UCheckbox :model-value="selectedBand.visible" :label="t('rd.bandVisible')" @update:model-value="toggleBandVisible(selectedBand.id)" />
                <template v-if="selectedBand.type === 'group_header' || selectedBand.type === 'group_footer'">
                  <span class="block text-[11px] text-muted">{{ t('rd.groupBy') }}</span>
                  <USelectMenu
                    size="xs"
                    class="w-full"
                    :model-value="selectedBand.groupByField"
                    :items="allFieldOptions"
                    value-key="value"
                    label-key="label"
                    :placeholder="t('rd.pickField')"
                    @update:model-value="updateBandGroupBy(selectedBand.id, String($event ?? ''))"
                  />
                </template>
              </div>
            </details>
          </template>

          <p v-else class="p-4 text-dimmed">{{ t('rd.nothingSelected') }}</p>
        </div>
      </aside>
    </div>

    <!-- ===== Status bar ===== -->
    <div class="flex items-center justify-between gap-3 px-3 h-7 shrink-0 border-t border-default bg-default text-[11px] text-muted" data-testid="rd-status">
      <span class="truncate">{{ statusText }}</span>
      <span class="flex items-center gap-3 shrink-0">
        <span>{{ t('rd.status.page') }}: {{ paperSize }} {{ landscape ? t('rd.landscape') : t('rd.portrait') }}</span>
        <span class="hidden lg:inline text-dimmed">{{ t('rd.status.zoomHint') }}</span>
        <span class="font-mono">{{ Math.round(zoom * 100) }}%</span>
      </span>
    </div>
  </div>
</template>

<style scoped>
.rd-group {
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  align-items: flex-start;
  gap: 0.25rem;
  padding: 0.25rem 0.75rem 0;
  border-right: 1px solid var(--ui-border);
}
.rd-group:last-child {
  border-right: 0;
}
.rd-caption {
  align-self: center;
  font-size: 10px;
  color: var(--ui-text-dimmed);
  white-space: nowrap;
}
.rd-big-btn {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 0.125rem;
  min-width: 3.75rem;
  padding: 0.25rem 0.375rem;
  border-radius: 0.375rem;
  font-size: 10px;
  line-height: 1.1;
  text-align: center;
  cursor: grab;
}
.rd-big-btn:hover {
  background: var(--ui-bg-elevated);
}
.rd-section {
  border-bottom: 1px solid var(--ui-border);
}
.rd-section > summary {
  display: flex;
  align-items: center;
  gap: 0.375rem;
  padding: 0.5rem 0.75rem;
  font-size: 11px;
  font-weight: 600;
  cursor: pointer;
  user-select: none;
  list-style: none;
}
.rd-section > summary::-webkit-details-marker {
  display: none;
}
.rd-section > summary::before {
  content: '▸';
  font-size: 10px;
  color: var(--ui-text-dimmed);
  transition: transform 0.15s;
}
.rd-section[open] > summary::before {
  transform: rotate(90deg);
}
.rd-grid {
  display: grid;
  grid-template-columns: 5.5rem 1fr;
  align-items: center;
  gap: 0.375rem 0.5rem;
  padding: 0 0.75rem 0.625rem;
}
.rd-grid > span {
  font-size: 11px;
  color: var(--ui-text-muted);
}
.rd-color {
  width: 100%;
  height: 1.75rem;
  border-radius: 0.25rem;
  border: 1px solid var(--ui-border);
  cursor: pointer;
}
</style>
