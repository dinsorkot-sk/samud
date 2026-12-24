export default defineNuxtConfig({
  compatibilityDate: '2025-07-15',
  devtools: { enabled: true },
  modules: ['@nuxt/ui', '@nuxt/content'],
  icon: {
    localApiEndpoint: '/_nuxt_icon',
    clientBundle: {
      scan: true,
    },
  },
  components: [
    { path: '~/components/brand', pathPrefix: false },
    '~/components',
  ],
  css: ['~/assets/css/main.css'],
  colorMode: {
    preference: 'dark',
  },
  app: {
    head: {
      link: [
        { rel: 'preconnect', href: 'https://fonts.googleapis.com' },
        { rel: 'preconnect', href: 'https://fonts.gstatic.com', crossorigin: '' },
        {
          rel: 'stylesheet',
          href: 'https://fonts.googleapis.com/css2?family=IBM+Plex+Mono:wght@400;500;600&family=IBM+Plex+Sans+Condensed:wght@400;500;600;700&family=IBM+Plex+Sans+Thai:wght@400;500;600;700&display=swap',
        },
      ],
    },
  },
  runtimeConfig: {
    // where server/routes/api finds the API (NUXT_API_PROXY changes it without a new build)
    apiProxy: process.env.SAMUD_API_PROXY || 'http://127.0.0.1:3001',
    public: {
      apiBase: process.env.NUXT_PUBLIC_API_BASE || '/api',
      baseDomain: process.env.NUXT_PUBLIC_BASE_DOMAIN || 'samud.app',
      defaultTenant: process.env.NUXT_PUBLIC_DEFAULT_TENANT || 'default',
      // NUXT_PUBLIC_SIGNUP_OPEN=false sends every sign-up button to the login page
      signupOpen: true,
    },
  },
  typescript: {
    strict: true,
  },
});
