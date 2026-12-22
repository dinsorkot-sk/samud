<script setup lang="ts">
function printDocument(): void {
  if (import.meta.client) {
    window.print();
  }
}
</script>

<template>
  <div class="min-h-screen flex flex-col">
    <header class="border-b border-default bg-default">
      <UContainer class="h-14 flex items-center justify-between gap-4">
        <SamudBrandMark size="sm" subtitle="// PORTAL" />
        <UButton
          label="Print / Download PDF"
          icon="i-lucide-printer"
          color="neutral"
          variant="outline"
          size="sm"
          class="samud-no-print"
          @click="printDocument"
        />
      </UContainer>
    </header>

    <main class="flex-1 py-8">
      <UContainer>
        <slot />
      </UContainer>
    </main>
  </div>
</template>
