<script setup lang="ts">
import type { Part } from '~/utils/automation';

defineProps<{ parts: Part[] }>();
</script>

<template>
  <span class="whitespace-pre-wrap break-words"><span v-for="(part, index) in parts" :key="index" :class="part.strong ? 'font-medium text-primary' : ''">{{ part.text }}</span></span>
</template>
