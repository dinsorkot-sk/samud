<script setup lang="ts">
interface Props {
  density?: 'subtle' | 'medium';
  align?: 'full' | 'right';
}

const props = withDefaults(defineProps<Props>(), {
  density: 'subtle',
  align: 'right',
});

const rows = [
  '01[::/#+*]..::[1+0=1]::[#*+=]..[0/1]..[::#]::[=+*]..01[::/#]',
  '.[::01]::[#*]..[+=01]::[::#]..[01/::]..[*+=]..[::01]::[#*+]',
  '[#+=01]::..[::#]::[01]..[*+:]..[::/#]..[=01]::[#*]..[::+01]',
  '::[01]::[#+=]..[*/::]..[01#]..[::+*]..[10=]..[::/#]::[*01]',
  '[+*]::[01=]..[::#]::[10/*]..[::+=]..[01#]::..[*::]::[10#]',
  '01[::/#]::[*+=]..[::01]::[#]..[=+*]..[::10]::[/#*]..[::01=]',
  '.[::+*]::[01#]..[::=]..[10/*]::..[#+=]..[::01]::[*::]..[10#]',
  '[#=]::[01/*]..[::+]..[#01]::[*=]..[::10]::[/#+]..[::01]::[*]',
  '::[10#]::[=+]..[::01]::[/*#]..[::+]..[01=]..[::#*]::[10/]',
  '[01]::[+*#]..[::=]..[10/]..[::#+]::[01*]..[::=]::[#10/*]',
  '.[::#]::[01+=]..[*::]..[10#]::[/+]..[::01]::[=*#]..[::10]',
  '[+=]::[10/#]..[::*]..[01+]..[::#=]::[10*]..[::/]::[01+#*]',
];

const opacityClass = computed(() =>
  props.density === 'medium'
    ? 'text-cobalt-700/[0.10] dark:text-cobalt-400/[0.16]'
    : 'text-cobalt-700/[0.06] dark:text-cobalt-400/[0.11]',
);

const maskClass = computed(() =>
  props.align === 'right'
    ? '[mask-image:radial-gradient(ellipse_at_80%_45%,black_25%,transparent_75%)]'
    : '[mask-image:radial-gradient(ellipse_at_center,black_20%,transparent_80%)]',
);
</script>

<template>
  <div
    aria-hidden="true"
    :class="[
      'samud-no-print pointer-events-none absolute inset-0 overflow-hidden select-none',
      maskClass,
    ]"
  >
    <div
      :class="[
        'flex h-full w-full flex-col justify-between font-mono text-[11px] leading-[1.45] tracking-[0.18em] whitespace-nowrap',
        opacityClass,
      ]"
    >
      <div v-for="(row, idx) in rows" :key="idx" class="overflow-hidden">
        {{ row }}{{ row }}
      </div>
    </div>
  </div>
</template>
