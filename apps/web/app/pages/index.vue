<script setup lang="ts">
import type { ButtonProps } from '@nuxt/ui';

definePageMeta({
  layout: 'default',
  middleware: [
    () => {
      const config = useRuntimeConfig();
      const url = useRequestURL();
      const host = url.hostname.toLowerCase();
      const baseDomain = String(config.public.baseDomain || 'samud.app').toLowerCase();

      const isSubdomainLocked =
        (host.endsWith('.localhost') && host.slice(0, -'.localhost'.length).length > 0)
        || (
          host !== `www.${baseDomain}`
          && host.endsWith(`.${baseDomain}`)
          && host.slice(0, -(`.${baseDomain}`).length).length > 0
        );

      if (isSubdomainLocked) {
        const auth = useAuthStore();
        return navigateTo(auth.isAuthenticated.value ? '/app' : '/login', { replace: true });
      }
    },
  ],
});

useSeoMeta({
  title: 'SAMUD ERP — No-Code ERP & Thai Accounting',
  description: 'Metadata-driven multi-tenant ERP and Thai VAT/WHT accounting platform built for growing teams.',
});

const { t } = useI18n();

const heroLinks = computed<ButtonProps[]>(() => [
  {
    label: t('landing.startFreeWorkspace'),
    to: '/signup',
    color: 'primary',
    size: 'lg',
    trailingIcon: 'i-lucide-arrow-right',
  },
  {
    label: t('landing.viewPricing'),
    to: '/pricing',
    color: 'neutral',
    variant: 'outline',
    size: 'lg',
  },
]);

const features = computed(() => [
  {
    icon: 'i-lucide-blocks',
    title: t('landing.featStudioTitle'),
    description: t('landing.featStudioDesc'),
  },
  {
    icon: 'i-lucide-receipt-text',
    title: t('landing.featVatTitle'),
    description: t('landing.featVatDesc'),
  },
  {
    icon: 'i-lucide-book-open-check',
    title: t('landing.featLedgerTitle'),
    description: t('landing.featLedgerDesc'),
  },
  {
    icon: 'i-lucide-shield-check',
    title: t('landing.featSecurityTitle'),
    description: t('landing.featSecurityDesc'),
  },
  {
    icon: 'i-lucide-building-2',
    title: t('landing.featCompanyTitle'),
    description: t('landing.featCompanyDesc'),
  },
  {
    icon: 'i-lucide-plug-zap',
    title: t('landing.featApiTitle'),
    description: t('landing.featApiDesc'),
  },
]);

const ctaLinks = computed<ButtonProps[]>(() => [
  {
    label: t('landing.createAccount'),
    to: '/signup',
    color: 'primary',
    size: 'lg',
    trailingIcon: 'i-lucide-arrow-right',
  },
  {
    label: t('landing.comparePlans'),
    to: '/pricing',
    color: 'neutral',
    variant: 'subtle',
    size: 'lg',
  },
]);
</script>

<template>
  <div>
    <div class="relative overflow-hidden border-b border-muted">
      <AsciiMatrixBg density="medium" align="right" class="hidden sm:block" />

      <UPageHero
        orientation="horizontal"
        :links="heroLinks"
        class="relative z-10"
      >
        <template #headline>
          <div class="flex flex-col gap-2">
            <span class="h-1 w-8 bg-primary" aria-hidden="true" />
            <span class="font-mono text-xs tracking-widest text-cobalt-600 dark:text-cobalt-400">
              // ERP_FOR_THAI_SME
            </span>
          </div>
        </template>

        <template #title>
          <span class="block tracking-tight">SAMUD ERP</span>
          <span class="mt-2 block text-2xl font-semibold tracking-tight text-toned sm:text-3xl">
            {{ t('landing.subtitle') }}
          </span>
        </template>

        <template #description>
          <span class="block font-mono text-sm text-cobalt-600 dark:text-cobalt-400">
            {{ t('landing.tagline') }}
          </span>
          <span class="mt-2 block">
            {{ t('landing.heroDescription') }}
          </span>
        </template>

        <div class="flex justify-center lg:justify-end">
          <TuiDashboardPreview />
        </div>
      </UPageHero>
    </div>

    <UPageSection
      id="features"
      headline="// SYSTEM_CAPABILITIES"
      :title="t('landing.featuresTitle')"
      :description="t('landing.featuresDesc')"
    >
      <UPageGrid>
        <UPageFeature
          v-for="feature in features"
          :key="feature.title"
          :icon="feature.icon"
          :title="feature.title"
          :description="feature.description"
        />
      </UPageGrid>
    </UPageSection>

    <UPageSection>
      <UPageCTA
        :title="t('landing.ctaTitle')"
        :description="t('landing.ctaDesc')"
        variant="subtle"
        :links="ctaLinks"
      />
    </UPageSection>
  </div>
</template>
