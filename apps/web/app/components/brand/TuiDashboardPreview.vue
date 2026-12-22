<script setup lang="ts">
interface MetricRow {
  label: string;
  percent: number;
  status: string;
  tone: 'primary' | 'success';
}

const metrics: MetricRow[] = [
  { label: 'SALES', percent: 82, status: '82%', tone: 'primary' },
  { label: 'STOCK', percent: 64, status: '64%', tone: 'primary' },
  { label: 'VAT', percent: 100, status: 'OK', tone: 'success' },
  { label: 'WHT', percent: 100, status: 'OK', tone: 'success' },
];
</script>

<template>
  <div
    role="img"
    aria-label="SAMUD ERP live dashboard preview showing Sales 82%, Stock 64%, VAT OK, WHT OK, and period 11/2569 locked"
    class="relative w-full max-w-md border border-cobalt-500/40 bg-default/90 font-mono text-xs shadow-lg backdrop-blur-xs dark:border-cobalt-400/40 dark:bg-cobalt-gray-950/90"
  >
    <div aria-hidden="true">
      <!-- Header bar -->
    <div class="flex items-center justify-between border-b border-cobalt-500/30 px-4 py-2.5 dark:border-cobalt-400/25">
      <span class="tracking-wide text-toned">SAMUD://dashboard</span>
      <span class="text-[10px] tracking-widest text-cobalt-600 dark:text-cobalt-400">[ LIVE ]</span>
    </div>

    <!-- Metrics -->
    <div class="space-y-3 px-4 py-4 samud-tabular">
      <div
        v-for="item in metrics"
        :key="item.label"
        class="grid grid-cols-[4.5rem_1fr_3rem] items-center gap-3"
      >
        <span class="font-medium tracking-wider text-toned">{{ item.label }}</span>
        <div class="h-3 w-full overflow-hidden bg-muted dark:bg-cobalt-gray-800">
          <div
            :class="[
              'h-full transition-all duration-300 motion-reduce:transition-none',
              item.tone === 'success' ? 'bg-success' : 'bg-primary',
            ]"
            :style="{ width: `${item.percent}%` }"
          />
        </div>
        <span
          :class="[
            'text-right font-medium',
            item.tone === 'success' ? 'text-success' : 'text-toned',
          ]"
        >
          {{ item.status }}
        </span>
      </div>
    </div>

    <!-- Terminal command footer -->
    <div class="space-y-1 border-t border-cobalt-500/30 px-4 py-3 dark:border-cobalt-400/25">
      <div class="text-muted">
        <span class="text-cobalt-500 dark:text-cobalt-400">&gt;</span> close_period --lock
      </div>
      <div class="font-medium text-success">
        [✓] งวด 11/2569 ล็อกแล้ว
      </div>
    </div>
    </div>
  </div>
</template>
