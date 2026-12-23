<script setup lang="ts">
import 'leaflet/dist/leaflet.css';
import type { LayerGroup, Map as LeafletMap, Marker } from 'leaflet';
import type { MapPin } from '~/utils/field';

const props = defineProps<{
  pins: MapPin[];
  trail?: Array<{ lat: number; lng: number }>;
  /** routes to compare: the active one is drawn on top */
  lines?: Array<{ id: string; points: Array<[number, number]>; active: boolean }>;
  tileUrl: string;
  tileAttribution?: string;
  /** id of the pin that may be dragged */
  draggable?: string | null;
}>();
const emit = defineEmits<{ select: [id: string]; moved: [id: string, at: { lat: number; lng: number }] }>();
const { t } = useI18n();

const element = ref<HTMLElement | null>(null);
/** the library or every tile failed: the page around the map stays usable */
const broken = ref(false);
let map: LeafletMap | null = null;
let layer: LayerGroup | null = null;
let leaflet: typeof import('leaflet') | null = null;
let markers: Marker[] = [];
let fitted = '';
let resize: ResizeObserver | null = null;

const escapeHtml = (text: string): string => text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

/** Built from text nodes only: names of customers never become HTML. */
function pinElement(pin: MapPin): HTMLElement {
  const root = document.createElement('div');
  root.className = `field-pin field-pin--${pin.kind} field-pin--${pin.tone}`;
  const dot = document.createElement('span');
  dot.className = 'field-pin__dot';
  const label = document.createElement('span');
  label.className = 'field-pin__text';
  label.textContent = pin.text;
  root.append(dot, label);
  return root;
}

function fit(): void {
  if (!map || !leaflet) return;
  const at = [...[...props.pins, ...(props.trail ?? [])].map((point) => [point.lat, point.lng] as [number, number]), ...(props.lines ?? []).flatMap((line) => line.points)];
  if (at.length) map.fitBounds(leaflet.latLngBounds(at), { padding: [48, 48], maxZoom: 16, animate: false });
}

function draw(): void {
  if (!map || !leaflet || !layer) return;
  layer.clearLayers();
  if (props.trail && props.trail.length > 1) {
    leaflet.polyline(props.trail.map((point) => [point.lat, point.lng]), { color: '#3b82f6', weight: 4, opacity: 0.7, interactive: false }).addTo(layer);
  }
  for (const line of [...(props.lines ?? [])].sort((a, b) => Number(a.active) - Number(b.active))) {
    leaflet.polyline(line.points, line.active ? { color: '#2563eb', weight: 6, opacity: 0.9, interactive: false } : { color: '#64748b', weight: 4, opacity: 0.6, dashArray: '6 8', interactive: false }).addTo(layer);
  }
  markers = props.pins.map((pin) => {
    const movable = props.draggable === pin.id;
    const marker = leaflet!.marker([pin.lat, pin.lng], {
      icon: leaflet!.divIcon({ className: '', html: pinElement(pin), iconSize: [14, 14], iconAnchor: [7, 7] }),
      title: pin.text, alt: pin.text, draggable: movable, keyboard: true, zIndexOffset: pin.kind === 'vehicle' ? 1000 : 0,
    });
    marker.on('click', () => emit('select', pin.id));
    if (movable) marker.on('dragend', () => { const at = marker.getLatLng().wrap(); emit('moved', pin.id, { lat: at.lat, lng: at.lng }); });
    return marker.addTo(layer!);
  });
  // move the view only when other things are shown, not each time a vehicle moves
  const shown = [...props.pins, ...(props.lines ?? [])].map((item) => item.id).sort().join('|');
  if (shown && shown !== fitted) { fitted = shown; fit(); }
}

onMounted(async () => {
  try {
    const L = await import('leaflet').then((module) => (module as unknown as { default?: typeof import('leaflet') }).default ?? module);
    if (!element.value) return;
    leaflet = L;
    map = L.map(element.value, { zoomControl: true, attributionControl: true }).setView([13.7563, 100.5018], 11);
    map.attributionControl.setPrefix(false);
    let loaded = false;
    L.tileLayer(props.tileUrl, { maxZoom: 19, attribution: escapeHtml(props.tileAttribution ?? '') })
      .on('tileload', () => { loaded = true; broken.value = false; })
      .on('tileerror', () => { if (!loaded) broken.value = true; })
      .addTo(map);
    layer = L.layerGroup().addTo(map);
    draw();
    resize = new ResizeObserver(() => map?.invalidateSize());
    resize.observe(element.value);
  } catch {
    broken.value = true;
  }
});
watch(() => [props.pins, props.trail, props.lines, props.draggable], draw);
onBeforeUnmount(() => {
  resize?.disconnect();
  map?.remove();
  map = null;
  markers = [];
});

function focus(id: string): void {
  const index = props.pins.findIndex((pin) => pin.id === id);
  const marker = markers[index];
  if (map && marker) map.setView(marker.getLatLng(), Math.max(map.getZoom(), 15));
}
defineExpose({ focus, fit });
</script>

<template>
  <div class="relative isolate h-full min-h-64 overflow-hidden rounded-lg border border-default bg-elevated">
    <div ref="element" class="absolute inset-0" role="region" :aria-label="t('field.map')" data-testid="field-map" />
    <UButton icon="i-lucide-maximize" color="neutral" variant="solid" size="sm" class="absolute right-2 top-2 z-[1000]" :aria-label="t('field.fitMap')" @click="fit" />
    <p v-if="broken" class="absolute inset-x-2 bottom-8 z-[1000] rounded bg-default/95 px-3 py-2 text-sm text-warning" role="status">{{ t('field.mapBroken') }}</p>
  </div>
</template>

<style>
.field-pin { position: relative; width: 14px; height: 14px; --pin: #64748b; }
.field-pin--primary { --pin: #2563eb; }
.field-pin--success { --pin: #16a34a; }
.field-pin--warning { --pin: #d97706; }
.field-pin--error { --pin: #dc2626; }
.field-pin__dot { position: absolute; inset: 0; border-radius: 9999px; background: var(--pin); border: 2px solid #fff; box-shadow: 0 1px 4px rgb(0 0 0 / 50%); }
.field-pin--vehicle .field-pin__dot { inset: -5px; border-width: 3px; }
.field-pin--place .field-pin__dot, .field-pin--stop .field-pin__dot { border-radius: 3px; }
.field-pin__text { position: absolute; left: 22px; top: -4px; max-width: 170px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; border-radius: 4px; background: #fff; color: #0f172a; padding: 1px 6px; font: 600 12px/20px 'IBM Plex Sans Thai', sans-serif; box-shadow: 0 1px 3px rgb(0 0 0 / 40%); }
.field-pin--vehicle .field-pin__text { background: var(--pin); color: #fff; }
</style>
