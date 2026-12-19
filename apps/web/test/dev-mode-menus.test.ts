import { describe, expect, it } from 'vitest';
import { isTechnicalMenu } from '../app/composables/useDevMode';

const node = (xmlId: string, action?: string) => ({ xmlId, name: 'n', action, sequence: 1, slug: 's', children: [] });

describe('isTechnicalMenu', () => {
  it('hides Settings > Technical and the per-model entries Studio adds under Settings', () => {
    expect(isTechnicalMenu(node('base.menu_technical'))).toBe(true);
    expect(isTechnicalMenu(node('studio.menu_x_account', 'studio.action_x_account'))).toBe(true);
  });
  it('keeps menus wired on purpose', () => {
    expect(isTechnicalMenu(node('studio.menu_app_x_ticket', 'studio.action_app_x_ticket'))).toBe(false);
    expect(isTechnicalMenu(node('studio.menu_e2e_tickets', 'studio.action_e2e_tickets'))).toBe(false);
    expect(isTechnicalMenu(node('pack_th_sales.menu_orders', 'pack_th_sales.action_orders'))).toBe(false);
    expect(isTechnicalMenu(node('base.menu_users', 'base.action_users'))).toBe(false);
  });
});
