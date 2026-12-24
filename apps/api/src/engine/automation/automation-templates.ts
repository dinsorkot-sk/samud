import type { RuleDraft } from './automation-draft';

export type TemplateArea = 'sales' | 'finance' | 'stock' | 'delivery' | 'customer' | 'general';
export interface RuleTemplate {
  id: string; area: TemplateArea; icon: string;
  title: { th: string; en: string }; about: { th: string; en: string };
  /** the first variant whose model and fields are installed is used; none: the template is not offered */
  variants: Array<{ fields: string[]; draft: (say: (th: string, en: string) => string, me: number) => Omit<RuleDraft, 'version' | 'name'> }>;
}

/** Starting points only: every number, person and text can be changed in the editor before the rule is saved. */
export const RULE_TEMPLATES: readonly RuleTemplate[] = [
  {
    id: 'big_order', area: 'sales', icon: 'i-lucide-badge-dollar-sign',
    title: { th: 'ออเดอร์ใหญ่ต้องมีคนดู', en: 'Someone checks big orders' },
    about: { th: 'เมื่อยืนยันใบขายที่ยอดถึงกำหนด สร้างงานให้คนที่เลือกเข้ามาตรวจ', en: 'When a large order is confirmed, the person you choose gets a to-do to check it' },
    variants: [{
      fields: ['x_name', 'x_state', 'x_partner_id', 'x_amount_total'],
      draft: (say, me) => ({
        kind: 'event', model: 'x_sale_order', event: 'state', stateValue: 'sale', match: 'all', conditions: [{ field: 'x_amount_total', op: '>=', value: 50_000 }],
        steps: [{ type: 'todo', user: { kind: 'user', id: me }, days: 0, summary: say('ตรวจออเดอร์ {x_name} ของ {x_partner_id} ยอด {x_amount_total} บาท', 'Check order {x_name} of {x_partner_id}, total {x_amount_total}') }],
      }),
    }],
  },
  {
    id: 'overdue_invoice', area: 'finance', icon: 'i-lucide-alarm-clock',
    title: { th: 'ตามลูกค้าที่ยังไม่จ่าย', en: 'Chase unpaid invoices' },
    about: { th: 'เมื่อออกใบกำกับไปครบ 30 วันแล้วยังรับเงินไม่ครบ สร้างงานให้โทรตาม', en: 'When an invoice is still unpaid 30 days after its date, create a to-do to call' },
    variants: [{
      fields: ['x_name', 'x_state', 'x_date', 'x_partner_id', 'x_amount_total', 'x_move_id'],
      draft: (say, me) => ({
        kind: 'date', model: 'x_sale_invoice', date: { field: 'x_date', offsetDays: 30 }, match: 'all',
        conditions: [{ field: 'x_state', op: '=', value: 'posted' }, { field: 'unpaid', op: '=', value: true }],
        steps: [{ type: 'todo', user: { kind: 'user', id: me }, days: 0, summary: say('โทรตามยอดค้างของ {x_partner_id} ใบ {x_name} ยอด {x_amount_total} บาท', 'Call {x_partner_id} about unpaid invoice {x_name}, {x_amount_total}') }],
      }),
    }],
  },
  {
    id: 'failed_delivery', area: 'delivery', icon: 'i-lucide-truck',
    title: { th: 'ส่งของไม่สำเร็จ ต้องมีคนตามต่อ', en: 'Follow up failed deliveries' },
    about: { th: 'เมื่อคนขับกดว่าส่งไม่สำเร็จ สร้างงานให้คนที่เลือกติดต่อลูกค้า', en: 'When a driver reports a failed delivery, someone gets a to-do to contact the customer' },
    variants: [{
      fields: ['x_title', 'x_state', 'x_fail_reason'],
      draft: (say, me) => ({
        kind: 'event', model: 'x_field_job', event: 'state', stateValue: 'failed', match: 'all', conditions: [],
        steps: [{ type: 'todo', user: { kind: 'user', id: me }, days: 0, summary: say('ติดต่อ {x_title} ส่งไม่สำเร็จ: {x_fail_reason}', 'Contact {x_title}, delivery failed: {x_fail_reason}') }],
      }),
    }],
  },
  {
    id: 'new_customer', area: 'customer', icon: 'i-lucide-user-plus',
    title: { th: 'ลูกค้าใหม่ ให้มีคนโทรหา', en: 'Call new customers' },
    about: { th: 'เมื่อเพิ่มลูกค้าใหม่ สร้างงานให้โทรไปแนะนำตัววันรุ่งขึ้น', en: 'When a customer is added, create a to-do to call them the next day' },
    variants: [
      {
        fields: ['x_name', 'x_contact_phone'],
        draft: (say, me) => ({
          kind: 'event', model: 'x_customer_profile', event: 'create', match: 'all', conditions: [],
          steps: [{ type: 'todo', user: { kind: 'user', id: me }, days: 1, summary: say('โทรหาลูกค้าใหม่ {x_name} {x_contact_phone}', 'Call new customer {x_name} {x_contact_phone}') }],
        }),
      },
      {
        fields: ['name'],
        draft: (say, me) => ({
          kind: 'event', model: 'res.partner', event: 'create', match: 'all', conditions: [],
          steps: [{ type: 'todo', user: { kind: 'user', id: me }, days: 1, summary: say('โทรหาลูกค้าใหม่ {name}', 'Call new customer {name}') }],
        }),
      },
    ],
  },
  {
    id: 'low_stock', area: 'stock', icon: 'i-lucide-package-open',
    title: { th: 'ของใกล้หมด เตือนให้สั่งซื้อ', en: 'Reorder low stock' },
    about: { th: 'เมื่อระบบตรวจพบของใกล้หมด สร้างงานให้คนสั่งซื้อ', en: 'When the daily check finds low stock, the buyer gets a to-do' },
    variants: [{
      fields: ['x_name', 'x_alert_type', 'x_product_id', 'x_qty_on_hand'],
      draft: (say, me) => ({
        kind: 'event', model: 'x_stock_alert', event: 'create', match: 'all', conditions: [{ field: 'x_alert_type', op: '=', value: 'low_stock' }],
        steps: [{ type: 'todo', user: { kind: 'user', id: me }, days: 0, summary: say('สั่งซื้อ {x_product_id} เหลือ {x_qty_on_hand}', 'Order {x_product_id}, {x_qty_on_hand} left') }],
      }),
    }],
  },
  {
    id: 'weekly_routine', area: 'general', icon: 'i-lucide-calendar-check',
    title: { th: 'งานประจำทุกสัปดาห์', en: 'Weekly routine' },
    about: { th: 'สร้างงานให้เองทุกวันจันทร์ 9 โมง เช่น นับสต็อก หรือเช็กยอดค้าง', en: 'Creates a to-do every Monday at 9:00, such as a stock count' },
    variants: [{
      fields: [],
      draft: (say, me) => ({
        kind: 'schedule', schedule: { every: 'week', weekday: 1, time: '09:00' }, match: 'all', conditions: [],
        steps: [{ type: 'todo', user: { kind: 'user', id: me }, days: 0, summary: say('นับสต็อกประจำสัปดาห์', 'Weekly stock count') }],
      }),
    }],
  },
  {
    id: 'quotation_follow_up', area: 'sales', icon: 'i-lucide-phone-call',
    title: { th: 'ตามใบเสนอราคาที่ยังเงียบ', en: 'Follow up quiet quotations' },
    about: { th: 'ใบเสนอราคาผ่านไป 3 วันยังไม่ยืนยัน สร้างงานให้คนขายโทรถาม', en: 'A quotation not confirmed after 3 days gives its salesperson a to-do' },
    variants: [{
      fields: ['x_name', 'x_date', 'x_state', 'x_partner_id', 'x_user_id'],
      draft: (say) => ({
        kind: 'date', model: 'x_sale_order', date: { field: 'x_date', offsetDays: 3 }, match: 'any',
        conditions: [{ field: 'x_state', op: '=', value: 'draft' }, { field: 'x_state', op: '=', value: 'sent' }],
        steps: [{ type: 'todo', user: { kind: 'field', field: 'x_user_id' }, days: 0, summary: say('โทรถาม {x_partner_id} เรื่องใบเสนอราคา {x_name}', 'Ask {x_partner_id} about quotation {x_name}') }],
      }),
    }],
  },
  {
    id: 'lead_closing', area: 'customer', icon: 'i-lucide-target',
    title: { th: 'เตือนก่อนถึงวันปิดการขาย', en: 'Remind before the closing date' },
    about: { th: 'ก่อนวันที่คาดว่าจะปิดการขาย 3 วัน สร้างงานให้คนดูแล', en: '3 days before the expected closing date, the salesperson gets a to-do' },
    variants: [{
      fields: ['x_name', 'x_date_deadline', 'x_user_id'],
      draft: (say) => ({
        kind: 'date', model: 'x_crm_lead', date: { field: 'x_date_deadline', offsetDays: -3 }, match: 'all', conditions: [],
        steps: [{ type: 'todo', user: { kind: 'field', field: 'x_user_id' }, days: 0, summary: say('ติดตาม {x_name} ก่อนวันปิดการขาย {x_date_deadline}', 'Follow up {x_name} before {x_date_deadline}') }],
      }),
    }],
  },
  {
    id: 'urgent_ticket', area: 'customer', icon: 'i-lucide-siren',
    title: { th: 'เรื่องด่วนจากลูกค้า ต้องมีคนรับ', en: 'Urgent tickets get an owner' },
    about: { th: 'เมื่อมีเรื่องแจ้งเข้ามาแบบด่วนมาก สร้างงานให้ผู้รับผิดชอบทันที', en: 'An urgent ticket gives its assignee a to-do right away' },
    variants: [{
      fields: ['x_name', 'x_subject', 'x_priority', 'x_assignee_id'],
      draft: (say) => ({
        kind: 'event', model: 'x_helpdesk_ticket', event: 'create', match: 'all', conditions: [{ field: 'x_priority', op: '=', value: 'urgent' }],
        steps: [{ type: 'todo', user: { kind: 'field', field: 'x_assignee_id' }, days: 0, summary: say('ตอบเรื่องด่วน {x_name} {x_subject}', 'Answer urgent ticket {x_name} {x_subject}') }],
      }),
    }],
  },
];
