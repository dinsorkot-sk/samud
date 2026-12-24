<script setup lang="ts">
import LocaleSwitcher from '~/components/shell/LocaleSwitcher.vue';

const { t } = useI18n();
</script>

<template>
  <div class="relative min-h-screen flex flex-col overflow-hidden px-4 py-6 sm:px-8 sm:py-8">
    <AsciiMatrixBg density="subtle" align="full" />

    <div class="relative z-10 flex w-full items-center justify-between gap-2">
      <UButton
        icon="i-lucide-chevron-left"
        to="/"
        :label="t('auth.backHome')"
        color="neutral"
        variant="subtle"
      />
      <LocaleSwitcher />
    </div>

    <div class="relative z-10 flex flex-1 flex-col items-center justify-center py-6">
      <div class="flex w-full max-w-sm flex-col items-center">
        <SamudBrandMark size="md" :subtitle="t('auth.tagline')" class="mb-6" />

        <UPageCard class="w-full border border-cobalt-500/25">
          <slot />
        </UPageCard>
      </div>
    </div>
  </div>
</template>
