<script setup lang="ts">
interface Props {
  size?: 'sm' | 'md' | 'lg';
  showText?: boolean;
  subtitle?: string;
}

const props = withDefaults(defineProps<Props>(), {
  size: 'md',
  showText: true,
  subtitle: undefined,
});

const boxSizeClass = computed(() => {
  switch (props.size) {
    case 'sm':
      return 'size-7 text-sm';
    case 'lg':
      return 'size-12 text-2xl';
    default:
      return 'size-8 text-base';
  }
});

const titleSizeClass = computed(() => {
  switch (props.size) {
    case 'sm':
      return 'text-base';
    case 'lg':
      return 'text-2xl';
    default:
      return 'text-lg';
  }
});
</script>

<template>
  <div
    :aria-label="!showText ? 'SAMUD ERP' : undefined"
    class="inline-flex items-center gap-2.5 select-none"
  >
    <div class="relative inline-flex items-center justify-center p-0.5">
      <span
        aria-hidden="true"
        class="pointer-events-none absolute -left-0.5 -top-1 font-mono text-[10px] leading-none text-cobalt-500/80 dark:text-cobalt-300/80"
      >┌</span>
      <span
        :aria-hidden="showText ? 'true' : undefined"
        :class="[
          boxSizeClass,
          'inline-flex items-center justify-center bg-cobalt-500 font-sans font-bold tracking-tight text-white shadow-xs',
        ]"
      >
        S
      </span>
      <span
        aria-hidden="true"
        class="pointer-events-none absolute -bottom-1 -right-0.5 font-mono text-[10px] leading-none text-cobalt-500/80 dark:text-cobalt-300/80"
      >┘</span>
    </div>

    <div v-if="showText" class="flex flex-col leading-none">
      <span :class="[titleSizeClass, 'font-bold tracking-tight text-highlighted']">
        SAMUD ERP
      </span>
      <span
        v-if="subtitle"
        class="mt-0.5 font-mono text-[11px] tracking-wide text-cobalt-600 dark:text-cobalt-400"
      >
        {{ subtitle }}
      </span>
    </div>
  </div>
</template>
