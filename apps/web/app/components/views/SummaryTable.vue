<script setup lang="ts">
defineProps<{
  /** heading of the first column */
  first: string;
  columns: string[];
  rows: Array<{ key: string; label: string; cells: string[] }>;
  total: string[];
  totalLabel: string;
}>();
</script>

<template>
  <table class="w-full border-collapse text-sm">
    <thead>
      <tr class="border-b border-default text-muted">
        <th scope="col" class="p-2 text-left font-medium">{{ first }}</th>
        <th v-for="column in columns" :key="column" scope="col" class="p-2 text-right font-medium">{{ column }}</th>
      </tr>
    </thead>
    <tbody>
      <tr v-for="row in rows" :key="row.key" class="break-inside-avoid border-b border-muted">
        <th scope="row" class="p-2 text-left font-normal break-words">{{ row.label }}</th>
        <td v-for="(cell, i) in row.cells" :key="i" class="whitespace-nowrap p-2 text-right tabular-nums">{{ cell }}</td>
      </tr>
      <!-- in the body, not a tfoot: browsers repeat a tfoot on every printed page -->
      <tr class="break-inside-avoid border-t-2 border-default font-semibold" data-testid="summary-total">
        <th scope="row" class="p-2 text-left">{{ totalLabel }}</th>
        <td v-for="(cell, i) in total" :key="i" class="whitespace-nowrap p-2 text-right tabular-nums">{{ cell }}</td>
      </tr>
    </tbody>
  </table>
</template>
