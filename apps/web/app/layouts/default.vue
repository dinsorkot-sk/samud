<script setup lang="ts">
import type { FooterColumn, NavigationMenuItem } from '@nuxt/ui';
import LocaleSwitcher from '~/components/shell/LocaleSwitcher.vue';

const { t } = useI18n();

const navItems = computed<NavigationMenuItem[]>(() => [
  { label: t('nav.features'), to: '/#features' },
  { label: t('nav.pricing'), to: '/pricing' },
  { label: t('nav.docs'), to: '/docs' },
  { label: t('nav.updates'), to: '/updates' },
]);

const footerColumns = computed<FooterColumn[]>(() => [
  {
    label: t('nav.product'),
    children: [
      { label: t('nav.features'), to: '/#features' },
      { label: t('nav.pricing'), to: '/pricing' },
      { label: t('nav.workspace'), to: '/app' },
    ],
  },
  {
    label: t('nav.resources'),
    children: [
      { label: t('nav.documentation'), to: '/docs' },
      { label: t('nav.updatesChangelog'), to: '/updates' },
      { label: t('common.signIn'), to: '/login' },
      { label: t('common.signUp'), to: '/signup' },
    ],
  },
  {
    label: t('nav.legal'),
    children: [
      { label: t('nav.privacyPolicy'), to: '/docs' },
      { label: t('nav.termsOfService'), to: '/docs' },
    ],
  },
]);
</script>

<template>
  <div class="min-h-screen flex flex-col">
    <UHeader to="/">
      <template #title>
        <SamudBrandMark size="sm" />
      </template>

      <UNavigationMenu :items="navItems" />

      <template #right>
        <LocaleSwitcher />
        <!-- phones have no room for these beside the name: they are in the menu -->
        <UColorModeButton class="hidden sm:inline-flex" />
        <UButton :label="t('common.signIn')" to="/login" color="neutral" variant="ghost" class="max-[359px]:hidden" />
        <UButton :label="t('common.signUp')" to="/signup" color="primary" class="hidden sm:inline-flex" />
      </template>

      <template #body>
        <UNavigationMenu :items="navItems" orientation="vertical" class="-mx-2.5" />
        <div class="mt-4 flex items-center gap-2 sm:hidden">
          <UButton :label="t('common.signIn')" to="/login" color="neutral" variant="outline" block class="flex-1" />
          <UButton :label="t('common.signUp')" to="/signup" color="primary" block class="flex-1" />
          <UColorModeButton />
        </div>
      </template>
    </UHeader>

    <UMain class="flex-1">
      <slot />
    </UMain>

    <UFooter>
      <template #left>
        <div class="flex flex-col gap-0.5">
          <span class="font-mono text-[11px] tracking-wider text-cobalt-600 dark:text-cobalt-400">
            // ERP_FOR_THAI_SME
          </span>
          <p class="text-sm text-muted">
            &copy; {{ new Date().getFullYear() }} SAMUD ERP. All rights reserved.
          </p>
        </div>
      </template>

      <UFooterColumns :columns="footerColumns" />

      <template #right>
        <UColorModeButton />
      </template>
    </UFooter>
  </div>
</template>
