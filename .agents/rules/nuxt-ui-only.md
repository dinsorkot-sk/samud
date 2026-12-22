---
trigger: glob
globs: apps/web/**/*
description: Enforce Nuxt UI components only with minimal customization based on Nuxt UI templates.
---

# Nuxt UI Only & Minimal Customization Rule

All frontend work in `apps/web` MUST follow these rules:

1. **Nuxt UI Components Only:**
   - Use only official **Nuxt UI** components (`UApp`, `UAuthForm`, `UDashboardGroup`, `UDashboardSidebar`, `UDashboardPanel`, `UDashboardNavbar`, `UDashboardSidebarToggle`, `UDashboardSidebarCollapse`, `UDashboardSearchButton`, `UNavigationMenu`, `UPageGrid`, `UPageCard`, `UTable`, `UForm`, `UFormField`, `UInput`, `USelectMenu`, `UCheckbox`, `UBadge`, `UButton`, `UCard`, `UModal`, `UDrawer`, `UTabs`, `UAlert`, `USkeleton`, `UPagination`, `UDropdownMenu`, etc.).
   - **Do not** build custom UI primitives (custom tables, modals, inputs, dropdowns, alerts, or badges).
   - Thin wrapper components (e.g., `SamudTable`, `SamudForm`) are allowed **only** to bind SAMUD Engine metadata (`fields_get`, `ui/view`, `ui/menus`) directly to Nuxt UI components.

2. **Template-First Layout:**
   - Base the application shell and page layouts on the **Nuxt UI Dashboard Template** (`UDashboardGroup` + `UDashboardSidebar` + `UDashboardPanel` + `UDashboardNavbar`).
   - Public/unauthenticated pages (`/login`, `/portal`) use `UContainer` + `UCard` without dashboard chrome.

3. **Minimal Customization:**
   - **Do not** write custom CSS overrides or restyle internal Nuxt UI component classes.
   - Limit styling to Tailwind utility classes for layout spacing/grid and minimal brand/theme tokens in `app.config.ts` or `app/assets/css/main.css` (`@import "tailwindcss"; @import "@nuxt/ui";`).

4. **Wireframe First:**
   - Before building or changing a user-facing page, ensure an aligned ASCII wireframe and Nuxt UI component map exist (see `.claude/skills/wireframe/SKILL.md` and `docs/wireframes/`).
