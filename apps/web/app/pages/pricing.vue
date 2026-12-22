<script setup lang="ts">
import type { AccordionItem, PricingPlanProps, TabsItem } from '@nuxt/ui';

definePageMeta({
  layout: 'default',
});

useSeoMeta({
  title: 'Pricing — SAMUD ERP',
  description: 'Simple, transparent plans for growing teams. Start free or try Pro for 14 days.',
});

const { t } = useI18n();
const billingCycle = ref<'monthly' | 'yearly'>('monthly');

const billingTabs = computed<TabsItem[]>(() => [
  { label: t('pricing.monthly'), value: 'monthly' },
  { label: t('pricing.yearly'), value: 'yearly' },
]);

const plans = computed<PricingPlanProps[]>(() => {
  const isYearly = billingCycle.value === 'yearly';

  return [
    {
      title: 'Starter',
      description: t('pricing.starterDesc'),
      price: '0 THB',
      billingCycle: t('pricing.perMonth'),
      billingPeriod: t('pricing.freeForever'),
      features: [
        t('pricing.starterF1'),
        t('pricing.starterF2'),
        t('pricing.starterF3'),
        t('pricing.starterF4'),
        t('pricing.starterF5'),
      ],
      button: {
        label: t('pricing.startFree'),
        to: '/signup?plan=starter',
        color: 'neutral',
        variant: 'outline',
        size: 'lg',
        block: true,
      },
    },
    {
      title: 'Pro',
      description: t('pricing.proDesc'),
      badge: t('pricing.recommended'),
      highlight: true,
      scale: true,
      price: isYearly ? '1,990 THB' : '1,990 THB',
      discount: isYearly ? '1,590 THB' : undefined,
      billingCycle: t('pricing.perMonth'),
      billingPeriod: isYearly ? t('pricing.billedAnnually') : t('pricing.billedMonthly'),
      terms: t('pricing.trialIncluded'),
      features: [
        t('pricing.proF1'),
        t('pricing.proF2'),
        t('pricing.proF3'),
        t('pricing.proF4'),
        t('pricing.proF5'),
      ],
      button: {
        label: t('pricing.startTrial'),
        to: '/signup?plan=pro',
        color: 'primary',
        size: 'lg',
        block: true,
      },
    },
    {
      title: 'Enterprise',
      description: t('pricing.enterpriseDesc'),
      price: t('pricing.enterprisePrice'),
      billingPeriod: t('pricing.enterprisePeriod'),
      features: [
        t('pricing.entF1'),
        t('pricing.entF2'),
        t('pricing.entF3'),
        t('pricing.entF4'),
        t('pricing.entF5'),
      ],
      button: {
        label: t('pricing.contactSales'),
        to: '/signup?plan=enterprise',
        color: 'neutral',
        variant: 'subtle',
        size: 'lg',
        block: true,
      },
    },
  ];
});

const faqItems = computed<AccordionItem[]>(() => [
  {
    label: t('pricing.faq1Q'),
    value: 'trial',
    content: t('pricing.faq1A'),
  },
  {
    label: t('pricing.faq2Q'),
    value: 'switch',
    content: t('pricing.faq2A'),
  },
  {
    label: t('pricing.faq3Q'),
    value: 'thai-tax',
    content: t('pricing.faq3A'),
  },
  {
    label: t('pricing.faq4Q'),
    value: 'isolation',
    content: t('pricing.faq4A'),
  },
]);
</script>

<template>
  <div>
    <div class="relative overflow-hidden border-b border-muted">
      <AsciiMatrixBg density="subtle" align="full" />

      <UPageHero
        headline="// TRANSPARENT_PLANS"
        :title="t('pricing.title')"
        :description="t('pricing.description')"
        class="relative z-10"
      >
        <template #links>
          <UTabs
            v-model="billingCycle"
            :items="billingTabs"
            :content="false"
            aria-label="Billing cycle"
          />
        </template>
      </UPageHero>
    </div>

    <UPageSection>
      <UPricingPlans scale>
        <UPricingPlan
          v-for="plan in plans"
          :key="plan.title"
          v-bind="plan"
        />
      </UPricingPlans>
    </UPageSection>

    <UPageSection
      :title="t('pricing.faqTitle')"
      :description="t('pricing.faqDesc')"
    >
      <div class="max-w-3xl mx-auto w-full">
        <UAccordion :items="faqItems" />
      </div>
    </UPageSection>
  </div>
</template>
