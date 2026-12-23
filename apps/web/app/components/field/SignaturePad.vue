<script setup lang="ts">
/** base64 PNG without the prefix, or null while empty */
const model = defineModel<string | null>({ required: true });
const { t } = useI18n();
const canvas = ref<HTMLCanvasElement | null>(null);
let drawing = false;

function at(event: PointerEvent): [number, number] {
  const box = canvas.value!.getBoundingClientRect();
  return [((event.clientX - box.left) / box.width) * canvas.value!.width, ((event.clientY - box.top) / box.height) * canvas.value!.height];
}
function start(event: PointerEvent): void {
  const context = canvas.value?.getContext('2d');
  if (!context) return;
  if (!model.value) { context.fillStyle = '#fff'; context.fillRect(0, 0, canvas.value!.width, canvas.value!.height); }
  canvas.value!.setPointerCapture(event.pointerId);
  drawing = true;
  context.lineWidth = 4;
  context.lineCap = 'round';
  context.lineJoin = 'round';
  context.strokeStyle = '#0f172a';
  context.beginPath();
  context.moveTo(...at(event));
}
function move(event: PointerEvent): void {
  if (!drawing) return;
  const context = canvas.value!.getContext('2d')!;
  context.lineTo(...at(event));
  context.stroke();
}
function end(): void {
  if (!drawing) return;
  drawing = false;
  model.value = canvas.value!.toDataURL('image/png').split(',')[1]!;
}
function clear(): void {
  canvas.value?.getContext('2d')?.clearRect(0, 0, canvas.value.width, canvas.value.height);
  model.value = null;
}
</script>

<template>
  <div>
    <canvas
      ref="canvas" width="800" height="300" class="h-36 w-full touch-none rounded-lg border border-default bg-white" role="img" :aria-label="t('field.signature')" data-testid="field-signature"
      @pointerdown.prevent="start" @pointermove.prevent="move" @pointerup="end" @pointercancel="end"
    />
    <UButton v-if="model" size="xs" color="neutral" variant="link" :label="t('field.clearSignature')" @click="clear" />
  </div>
</template>
