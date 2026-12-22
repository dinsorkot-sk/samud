<script setup lang="ts">
import type { TableColumn } from '@nuxt/ui';
import { ApiError } from '~/composables/useApi';
import { matchSuggestedMoveLines, parseBankCsv } from '~/utils/bankCsv';

definePageMeta({
  layout: 'app',
  middleware: ['auth', 'company-context'],
});

useSeoMeta({
  title: 'Payment Reconciliation — SAMUD ERP',
});

type Many2OneValue = number | [number, string] | { id?: number; display_name?: string; name?: string } | null | undefined;

interface MoveLineRecord {
  id: number;
  display_name?: string;
  name?: string;
  x_name?: string;
  x_ref?: string;
  x_date?: string;
  date?: string;
  create_date?: string;
  x_move_id?: Many2OneValue;
  x_partner_id?: Many2OneValue;
  x_account_id?: Many2OneValue;
  x_currency_id?: Many2OneValue;
  x_company_currency_id?: Many2OneValue;
  x_company_id?: Many2OneValue;
  x_full_id?: Many2OneValue;
  x_debit?: number;
  x_credit?: number;
  x_balance?: number;
  x_amount_currency?: number;
  x_residual?: number;
  x_residual_currency?: number;
  x_reconcilable?: boolean;
}

interface ButtonInfo {
  name: string | null;
  action: string | null;
  method: string | null;
}

interface ErrorBanner {
  status?: number;
  title: string;
  message: string;
}

const api = useApi();
const toast = useToast();
const { formatMoney, formatDate } = useFormatters();
const { t } = useI18n();
const { canAccessReconciliation } = useStaffRole();

useSeoMeta({
  title: () => `${t('reconciliation.title')} — SAMUD ERP`,
});

const loading = ref(true);
const loadingReconciled = ref(false);
const submitting = ref(false);
const modelNotInstalled = ref(false);
const permissionDenied = ref(false);
const errorBanner = ref<ErrorBanner | null>(null);

const activeTab = ref<'open' | 'reconciled' | 'bank'>('open');
const unreconciledLines = ref<MoveLineRecord[]>([]);
const reconciledLines = ref<MoveLineRecord[]>([]);

interface BankStatementLineRecord {
  id: number;
  x_statement_id?: Many2OneValue;
  x_date: string;
  x_name: string;
  x_ref?: string;
  x_amount: number;
  x_is_reconciled?: boolean;
  x_move_line_id?: Many2OneValue;
}

const { activeCompany } = useAuthStore();
const bankLines = ref<BankStatementLineRecord[]>([]);
const linkedMoveLineIds = ref<number[]>([]);
const bankJournals = ref<Array<{ id: number; x_name: string; x_code: string; x_default_account_id?: Many2OneValue }>>([]);
const bankJournalOptions = computed(() =>
  bankJournals.value.map((j) => ({
    value: j.id,
    label: j.x_code ? `${j.x_code} · ${j.x_name}` : j.x_name,
  })),
);
const loadingBank = ref(false);
const importingBank = ref(false);
const matchingLineId = ref<number | null>(null);
const stmtRef = ref(`STMT-${new Date().toISOString().slice(0, 10)}`);
const stmtDate = ref(new Date().toISOString().slice(0, 10));
const stmtBalanceStart = ref(0);
const stmtJournalId = ref<number | undefined>(undefined);
const csvText = ref('');

const reconcileActionKey = ref('th_accounting.reconcile');
const unreconcileActionKey = ref('th_accounting.unreconcile');

const selectedPaymentIds = ref<number[]>([]);
const selectedInvoiceIds = ref<number[]>([]);
const allocateAmount = ref<number>(0);

const confirmModalOpen = ref(false);
const confirmMode = ref<'reconcile' | 'unreconcile'>('reconcile');
const pendingUnreconcileLine = ref<MoveLineRecord | null>(null);

function idOf(value: Many2OneValue): number | undefined {
  if (typeof value === 'number') return value;
  if (Array.isArray(value)) return typeof value[0] === 'number' ? value[0] : undefined;
  if (value && typeof value === 'object' && typeof value.id === 'number') return value.id;
  return undefined;
}

function m2oLabel(value: Many2OneValue): string {
  if (value === null || value === undefined) return '';
  if (Array.isArray(value)) {
    return typeof value[1] === 'string' ? value[1] : `#${value[0]}`;
  }
  if (typeof value === 'object') {
    if (typeof value.display_name === 'string' && value.display_name.trim()) {
      return value.display_name.trim();
    }
    if (typeof value.name === 'string' && value.name.trim()) {
      return value.name.trim();
    }
    if (typeof value.id === 'number') {
      return `#${value.id}`;
    }
    return '';
  }
  if (typeof value === 'number') {
    return `#${value}`;
  }
  return '';
}

function lineReference(line: MoveLineRecord): string {
  return (
    line.display_name
    || line.x_name
    || m2oLabel(line.x_move_id)
    || line.name
    || line.x_ref
    || `#${line.id}`
  );
}

function linePartner(line: MoveLineRecord): string {
  return m2oLabel(line.x_partner_id) || t('reconciliation.noPartner');
}

function lineCurrency(line: MoveLineRecord): string {
  return m2oLabel(line.x_currency_id) || 'THB';
}

function lineDateValue(line: MoveLineRecord): string {
  return formatDate(line.x_date ?? line.date ?? line.create_date);
}

function signedResidual(line: MoveLineRecord): number {
  const raw = line.x_residual_currency ?? line.x_residual ?? 0;
  return Number.isFinite(Number(raw)) ? Number(raw) : 0;
}

function lineResidualAbs(line: MoveLineRecord): number {
  return Math.abs(signedResidual(line));
}

function lineOriginalAbs(line: MoveLineRecord): number {
  const raw = line.x_amount_currency ?? line.x_balance ?? 0;
  return Math.abs(Number.isFinite(Number(raw)) ? Number(raw) : 0);
}

const payments = computed(() =>
  unreconciledLines.value.filter((line) => signedResidual(line) < 0),
);

const invoices = computed(() =>
  unreconciledLines.value.filter((line) => signedResidual(line) > 0),
);

const selectedPayments = computed(() =>
  payments.value.filter((line) => selectedPaymentIds.value.includes(line.id)),
);

const selectedInvoices = computed(() =>
  invoices.value.filter((line) => selectedInvoiceIds.value.includes(line.id)),
);

const selectedPaymentsTotal = computed(() =>
  selectedPayments.value.reduce((sum, line) => sum + lineResidualAbs(line), 0),
);

const selectedInvoicesTotal = computed(() =>
  selectedInvoices.value.reduce((sum, line) => sum + lineResidualAbs(line), 0),
);

const maxAllocatable = computed(() =>
  Math.min(selectedPaymentsTotal.value, selectedInvoicesTotal.value),
);

const activeCurrency = computed(() => {
  const first = selectedPayments.value[0] ?? selectedInvoices.value[0];
  return first ? lineCurrency(first) : 'THB';
});

const canReconcile = computed(
  () =>
    selectedPaymentIds.value.length > 0
    && selectedInvoiceIds.value.length > 0
    && allocateAmount.value > 0
    && !submitting.value,
);

watch(
  [selectedPaymentIds, selectedInvoiceIds],
  () => {
    allocateAmount.value = Number(maxAllocatable.value.toFixed(2));
  },
  { deep: true },
);

function isPaymentSelected(id: number): boolean {
  return selectedPaymentIds.value.includes(id);
}

function isInvoiceSelected(id: number): boolean {
  return selectedInvoiceIds.value.includes(id);
}

function togglePayment(id: number, checked: boolean | 'indeterminate'): void {
  if (checked === true) {
    if (!selectedPaymentIds.value.includes(id)) {
      selectedPaymentIds.value = [...selectedPaymentIds.value, id];
    }
  } else {
    selectedPaymentIds.value = selectedPaymentIds.value.filter((item) => item !== id);
  }
}

function toggleInvoice(id: number, checked: boolean | 'indeterminate'): void {
  if (checked === true) {
    if (!selectedInvoiceIds.value.includes(id)) {
      selectedInvoiceIds.value = [...selectedInvoiceIds.value, id];
    }
  } else {
    selectedInvoiceIds.value = selectedInvoiceIds.value.filter((item) => item !== id);
  }
}

const paymentColumns = computed<TableColumn<MoveLineRecord>[]>(() => [
  { id: 'select', header: () => null },
  { id: 'reference', header: t('reconciliation.colPayment') },
  { id: 'partner', header: t('reconciliation.colPartner') },
  { id: 'date', header: t('reconciliation.colDate') },
  { id: 'residual', header: t('reconciliation.colOpenAmount') },
]);

const invoiceColumns = computed<TableColumn<MoveLineRecord>[]>(() => [
  { id: 'select', header: () => null },
  { id: 'reference', header: t('reconciliation.colInvoice') },
  { id: 'partner', header: t('reconciliation.colPartner') },
  { id: 'date', header: t('reconciliation.colDate') },
  { id: 'residual', header: t('reconciliation.colOpenAmount') },
]);

const reconciledColumns = computed<TableColumn<MoveLineRecord>[]>(() => [
  { id: 'reference', header: t('reconciliation.colMoveLine') },
  { id: 'partner', header: t('reconciliation.colPartner') },
  { id: 'date', header: t('reconciliation.colDate') },
  { id: 'amount', header: t('reconciliation.colAmount') },
  { id: 'actions', header: () => null },
]);

function isModelMissingError(err: unknown): boolean {
  if (!(err instanceof ApiError)) return false;
  if (err.status === 404) return true;
  const msg = err.message.toLowerCase();
  return (
    msg.includes('unknown model')
    || msg.includes('not found')
    || msg.includes('does not exist')
  );
}

function formatApiError(err: unknown, fallback: string): ErrorBanner {
  if (err instanceof ApiError) {
    if (err.status === 403) {
      return {
        status: 403,
        title: 'Permission Denied (403)',
        message: err.message || 'You do not have permission to perform reconciliation on move lines.',
      };
    }
    if (err.status === 422) {
      return {
        status: 422,
        title: 'Reconciliation Validation Error (422)',
        message: err.message || 'Selected lines could not be reconciled. Verify currency, partner, and allocation amount.',
      };
    }
    return {
      status: err.status,
      title: `Request Error (${err.status})`,
      message: err.message || fallback,
    };
  }
  return {
    title: 'Request Failed',
    message: err instanceof Error ? err.message : fallback,
  };
}

async function discoverButtonKeys(): Promise<void> {
  try {
    const res = await api.post<{ buttons?: ButtonInfo[] }>('/ui/buttons/x_move_line', {});
    const buttons = res.buttons ?? [];
    for (const btn of buttons) {
      const key = btn.action || btn.method;
      if (!key) continue;
      const label = `${btn.name || ''} ${key}`.toLowerCase();
      if (label.includes('unreconcil') || label.includes('unmatch')) {
        unreconcileActionKey.value = key;
      } else if (label.includes('reconcil') || label.includes('match')) {
        reconcileActionKey.value = key;
      }
    }
  } catch {
    // Keep default action keys when ui/buttons is unavailable
  }
}

async function loadReconciledLines(): Promise<void> {
  loadingReconciled.value = true;
  try {
    const res = await api.post<{ records?: MoveLineRecord[] }>('/model/x_move_line/search_read', {
      domain: [
        ['x_reconcilable', '=', true],
        ['x_residual_currency', '=', 0],
      ],
      limit: 100,
    });
    reconciledLines.value = res.records ?? [];
  } catch {
    reconciledLines.value = [];
  } finally {
    loadingReconciled.value = false;
  }
}

async function loadMoveLines(): Promise<void> {
  loading.value = true;
  errorBanner.value = null;
  modelNotInstalled.value = false;
  permissionDenied.value = false;

  if (!canAccessReconciliation.value) {
    permissionDenied.value = true;
    loading.value = false;
    return;
  }

  try {
    const [searchRes] = await Promise.all([
      api.post<{ records?: MoveLineRecord[] }>('/model/x_move_line/search_read', {
        domain: [
          ['x_reconcilable', '=', true],
          ['x_residual_currency', '!=', 0],
        ],
        limit: 200,
      }),
      discoverButtonKeys(),
    ]);

    unreconciledLines.value = searchRes.records ?? [];
    if (activeTab.value === 'reconciled') {
      await loadReconciledLines();
    }
  } catch (err: unknown) {
    if (isPermissionDeniedError(err)) {
      permissionDenied.value = true;
      unreconciledLines.value = [];
    } else if (isModelMissingError(err)) {
      modelNotInstalled.value = true;
      unreconciledLines.value = [];
    } else {
      errorBanner.value = formatApiError(err, 'Unable to load unreconciled move lines.');
    }
  } finally {
    loading.value = false;
  }
}

watch(activeTab, (tab) => {
  if (tab === 'reconciled' && !modelNotInstalled.value && reconciledLines.value.length === 0) {
    void loadReconciledLines();
  }
});

onMounted(() => {
  void loadMoveLines();
});

function openReconcileModal(): void {
  if (!canReconcile.value) return;
  confirmMode.value = 'reconcile';
  pendingUnreconcileLine.value = null;
  confirmModalOpen.value = true;
}

function openUnreconcileModal(line: MoveLineRecord): void {
  confirmMode.value = 'unreconcile';
  pendingUnreconcileLine.value = line;
  confirmModalOpen.value = true;
}

async function confirmAction(): Promise<void> {
  submitting.value = true;
  errorBanner.value = null;

  try {
    if (confirmMode.value === 'reconcile') {
      const ids = Array.from(new Set([...selectedPaymentIds.value, ...selectedInvoiceIds.value]));
      await api.post('/model/x_move_line/button', {
        ids,
        action: reconcileActionKey.value,
      });
      confirmModalOpen.value = false;
      toast.add({
        title: t('reconciliation.reconcileSuccess'),
        description: `${formatMoney(allocateAmount.value, activeCurrency.value)} (${ids.length})`,
        color: 'success',
      });
      selectedPaymentIds.value = [];
      selectedInvoiceIds.value = [];
      allocateAmount.value = 0;
      await loadMoveLines();
    } else if (pendingUnreconcileLine.value) {
      const target = pendingUnreconcileLine.value;
      await api.post('/model/x_move_line/button', {
        ids: [target.id],
        action: unreconcileActionKey.value,
      });
      confirmModalOpen.value = false;
      pendingUnreconcileLine.value = null;
      toast.add({
        title: t('reconciliation.unreconcileSuccess'),
        description: lineReference(target),
        color: 'success',
      });
      await Promise.all([loadMoveLines(), loadReconciledLines()]);
    }
  } catch (err: unknown) {
    // Close modal and show UAlert while preserving all selected lines and allocateAmount
    confirmModalOpen.value = false;
    errorBanner.value = formatApiError(
      err,
      confirmMode.value === 'reconcile'
        ? 'Reconciliation failed.'
        : 'Unable to unreconcile move line.',
    );
  } finally {
    submitting.value = false;
  }
}

const parsedCsvResult = computed(() => parseBankCsv(csvText.value, stmtDate.value));
const parsedCsvLines = computed(() => parsedCsvResult.value.lines);
const skippedCsvRows = computed(() => parsedCsvResult.value.skipped);

function handleCsvFile(event: Event): void {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => { csvText.value = typeof reader.result === 'string' ? reader.result : ''; };
  reader.readAsText(file);
}

async function loadBankData(): Promise<void> {
  loadingBank.value = true;
  errorBanner.value = null;
  try {
    const [linesRes, linkedRes, journalsRes] = await Promise.all([
      api.post<{ records?: BankStatementLineRecord[] }>('/model/x_bank_statement_line/search_read', {
        domain: [['x_is_reconciled', '=', false]],
        limit: 200,
      }),
      api.post<{ records?: Array<{ x_move_line_id?: Many2OneValue }> }>('/model/x_bank_statement_line/search_read', {
        domain: [['x_move_line_id', '!=', false]],
        fields: ['x_move_line_id'],
        limit: 500,
      }),
      api.post<{ records?: Array<{ id: number; x_name: string; x_code: string; x_default_account_id?: Many2OneValue }> }>('/model/x_journal/search_read', {
        domain: [['x_type', 'in', ['bank', 'cash']]],
        fields: ['id', 'x_name', 'x_code', 'x_default_account_id'],
        limit: 50,
      }),
    ]);
    bankLines.value = linesRes.records ?? [];
    linkedMoveLineIds.value = (linkedRes.records ?? [])
      .map((r) => idOf(r.x_move_line_id))
      .filter((id): id is number => typeof id === 'number');
    bankJournals.value = journalsRes.records ?? [];
    if (!stmtJournalId.value && bankJournals.value[0]) {
      stmtJournalId.value = bankJournals.value[0].id;
    }
  } catch (err: unknown) {
    bankLines.value = [];
    errorBanner.value = formatApiError(err, 'Unable to load bank statement lines.');
  } finally {
    loadingBank.value = false;
  }
}

watch(activeTab, (tab) => {
  if (tab === 'bank') void loadBankData();
});

async function importBankStatement(): Promise<void> {
  if (!parsedCsvLines.value.length || !activeCompany.value) return;
  importingBank.value = true;
  errorBanner.value = null;
  try {
    const netTotal = parsedCsvLines.value.reduce((s, l) => s + l.amount, 0);
    await api.post('/model/x_bank_statement/create', {
      values: {
        x_name: stmtRef.value.trim() || `STMT-${stmtDate.value}`,
        x_date: stmtDate.value,
        x_balance_start: stmtBalanceStart.value,
        x_balance_end_real: Number((stmtBalanceStart.value + netTotal).toFixed(2)),
        x_company_id: activeCompany.value,
        ...(stmtJournalId.value ? { x_journal_id: stmtJournalId.value } : {}),
        x_line_ids: parsedCsvLines.value.map((line) => ({
          op: 'create',
          values: {
            x_date: line.date,
            x_name: line.name,
            x_ref: line.ref,
            x_amount: line.amount,
            x_company_id: activeCompany.value,
          },
        })),
      },
    });
    toast.add({
      title: 'Bank statement imported',
      description: `Imported ${parsedCsvLines.value.length} statement lines.`,
      color: 'success',
    });
    csvText.value = '';
    await loadBankData();
  } catch (err: unknown) {
    errorBanner.value = formatApiError(err, 'Failed to import bank statement.');
  } finally {
    importingBank.value = false;
  }
}

const suggestedMoveLineMap = computed(() =>
  matchSuggestedMoveLines(bankLines.value, unreconciledLines.value, linkedMoveLineIds.value),
);

function suggestedMoveLine(stmtLine: BankStatementLineRecord): MoveLineRecord | undefined {
  return suggestedMoveLineMap.value[stmtLine.id];
}

async function resolveBankAccountId(companyId: number, journalId?: number): Promise<number | undefined> {
  const journal = bankJournals.value.find((j) => j.id === journalId) ?? bankJournals.value[0];
  const fromJournal = idOf(journal?.x_default_account_id);
  if (fromJournal) return fromJournal;
  const res = await api.post<{ records?: Array<{ id: number }> }>('/model/x_account/search_read', {
    domain: [['x_company_id', '=', companyId], ['x_code', '=', '1110']],
    fields: ['id'],
    limit: 1,
  });
  return res.records?.[0]?.id;
}

async function matchBankLine(stmtLine: BankStatementLineRecord, moveLine?: MoveLineRecord): Promise<void> {
  matchingLineId.value = stmtLine.id;
  errorBanner.value = null;
  try {
    if (moveLine) {
      const absAmount = Number(Math.abs(stmtLine.x_amount).toFixed(2));
      const companyId = idOf(moveLine.x_company_id) ?? activeCompany.value;
      const moveLineAccountId = idOf(moveLine.x_account_id);
      const currencyId = idOf(moveLine.x_currency_id) ?? idOf(moveLine.x_company_currency_id);
      const companyCurrencyId = idOf(moveLine.x_company_currency_id) ?? currencyId;
      const partnerId = idOf(moveLine.x_partner_id);
      const journalId = stmtJournalId.value ?? bankJournals.value[0]?.id;
      const bankAccountId = companyId ? await resolveBankAccountId(companyId, journalId) : undefined;

      if (!companyId || !moveLineAccountId || !currencyId || !companyCurrencyId || !bankAccountId || absAmount <= 0) {
        throw new Error('Missing account, currency, or company details to post bank entry.');
      }

      const isPositiveStmt = stmtLine.x_amount > 0;
      const moveRes = await api.post<{ ids?: number[] }>('/model/x_move/create', {
        values: {
          x_move_type: 'entry',
          x_state: 'draft',
          x_company_id: companyId,
          ...(journalId ? { x_journal_id: journalId } : {}),
          x_currency_id: currencyId,
          x_company_currency_id: companyCurrencyId,
          ...(partnerId ? { x_partner_id: partnerId } : {}),
          x_date: stmtLine.x_date || stmtDate.value,
          x_ref: stmtLine.x_ref || stmtLine.x_name,
          x_line_ids: [
            {
              op: 'create',
              values: {
                x_name: stmtLine.x_name,
                x_role: 'bank',
                x_account_id: bankAccountId,
                ...(partnerId ? { x_partner_id: partnerId } : {}),
                x_debit: isPositiveStmt ? absAmount : 0,
                x_credit: isPositiveStmt ? 0 : absAmount,
                x_currency_id: currencyId,
                x_company_currency_id: companyCurrencyId,
                x_company_id: companyId,
                x_amount_currency: isPositiveStmt ? absAmount : -absAmount,
              },
            },
            {
              op: 'create',
              values: {
                x_name: stmtLine.x_name,
                x_role: isPositiveStmt ? 'receivable' : 'payable',
                x_account_id: moveLineAccountId,
                ...(partnerId ? { x_partner_id: partnerId } : {}),
                x_debit: isPositiveStmt ? 0 : absAmount,
                x_credit: isPositiveStmt ? absAmount : 0,
                x_currency_id: currencyId,
                x_company_currency_id: companyCurrencyId,
                x_company_id: companyId,
                x_amount_currency: isPositiveStmt ? -absAmount : absAmount,
              },
            },
          ],
        },
      });
      const moveId = moveRes.ids?.[0];
      if (!moveId) {
        throw new Error('Failed to create bank journal entry.');
      }

      await api.post('/model/x_move/button', {
        ids: [moveId],
        action: 'th_accounting.move_post',
      });

      const createdLinesRes = await api.post<{ records?: Array<{ id: number }> }>('/model/x_move_line/search_read', {
        domain: [
          ['x_move_id', '=', moveId],
          ['x_account_id', '=', moveLineAccountId],
          ['x_reconcilable', '=', true],
        ],
        fields: ['id'],
        limit: 1,
      });
      const counterpartLineId = createdLinesRes.records?.[0]?.id;
      if (!counterpartLineId) {
        throw new Error('Posted bank entry has no reconcilable counterpart line.');
      }

      await api.post('/model/x_move_line/button', {
        ids: [moveLine.id, counterpartLineId],
        action: reconcileActionKey.value,
      });
    }

    await api.post('/model/x_bank_statement_line/write', {
      ids: [stmtLine.id],
      values: {
        x_is_reconciled: true,
        ...(moveLine ? { x_move_line_id: moveLine.id } : {}),
      },
    });
    toast.add({
      title: 'Statement line reconciled',
      description: moveLine ? `Matched & reconciled with ${lineReference(moveLine)}.` : 'Marked as reconciled.',
      color: 'success',
    });
    await Promise.all([
      loadBankData(),
      loadMoveLines(),
      ...(reconciledLines.value.length > 0 ? [loadReconciledLines()] : []),
    ]);
  } catch (err: unknown) {
    errorBanner.value = formatApiError(err, 'Failed to reconcile statement line.');
  } finally {
    matchingLineId.value = null;
  }
}
</script>

<template>
  <div class="flex flex-col gap-5 w-full">
    <div class="flex flex-wrap items-center justify-between gap-3">
      <div>
        <h1 class="text-2xl font-semibold tracking-tight">
          {{ t('reconciliation.title') }}
        </h1>
        <p class="text-sm text-muted">
          {{ t('reconciliation.subtitle') }}
        </p>
      </div>

      <div class="flex items-center gap-2">
        <div class="inline-flex rounded-lg border border-default p-0.5 bg-elevated/40">
          <UButton
            :label="t('reconciliation.tabOpen')"
            size="xs"
            :color="activeTab === 'open' ? 'primary' : 'neutral'"
            :variant="activeTab === 'open' ? 'solid' : 'ghost'"
            @click="activeTab = 'open'"
          />
          <UButton
            :label="t('reconciliation.tabReconciled')"
            size="xs"
            :color="activeTab === 'reconciled' ? 'primary' : 'neutral'"
            :variant="activeTab === 'reconciled' ? 'solid' : 'ghost'"
            @click="activeTab = 'reconciled'"
          />
          <UButton
            :label="t('reconciliation.tabBank')"
            size="xs"
            :color="activeTab === 'bank' ? 'primary' : 'neutral'"
            :variant="activeTab === 'bank' ? 'solid' : 'ghost'"
            @click="activeTab = 'bank'"
          />
        </div>

        <UButton
          :label="t('reconciliation.refresh')"
          icon="i-lucide-refresh-cw"
          color="neutral"
          variant="outline"
          size="sm"
          :loading="loading || loadingReconciled"
          @click="loadMoveLines"
        />
      </div>
    </div>

    <UAlert
      v-if="errorBanner"
      color="error"
      variant="subtle"
      icon="i-lucide-alert-circle"
      :title="errorBanner.title"
      :description="errorBanner.message"
    >
      <template #actions>
        <UButton
          :label="t('reconciliation.dismiss')"
          color="error"
          variant="ghost"
          size="xs"
          @click="errorBanner = null"
        />
      </template>
    </UAlert>

    <!-- Permission denied state -->
    <UEmpty
      v-if="!loading && permissionDenied"
      icon="i-lucide-shield-alert"
      :title="t('reconciliation.permissionDeniedTitle')"
      :description="t('reconciliation.permissionDeniedDesc')"
    >
      <template #actions>
        <UButton
          :label="t('reconciliation.backToWorkspace')"
          icon="i-lucide-arrow-left"
          color="primary"
          to="/app"
        />
      </template>
    </UEmpty>

    <!-- Model not installed state -->
    <UEmpty
      v-else-if="!loading && modelNotInstalled"
      icon="i-lucide-layers"
      :title="t('reconciliation.notInstalledTitle')"
      :description="t('reconciliation.notInstalledDesc')"
    >
      <template #actions>
        <UButton
          :label="t('reconciliation.openCompanyPacks')"
          icon="i-lucide-building-2"
          color="primary"
          to="/admin/company"
        />
        <UButton
          :label="t('staff.retry')"
          color="neutral"
          variant="outline"
          @click="loadMoveLines"
        />
      </template>
    </UEmpty>

    <!-- Open / Unreconciled Tab -->
    <template v-else-if="activeTab === 'open'">
      <UEmpty
        v-if="!loading && unreconciledLines.length === 0 && !errorBanner"
        icon="i-lucide-check-circle-2"
        :title="t('reconciliation.allReconciledTitle')"
        :description="t('reconciliation.allReconciledDesc')"
      >
        <template #actions>
          <UButton
            :label="t('reconciliation.refresh')"
            icon="i-lucide-refresh-cw"
            color="primary"
            variant="outline"
            @click="loadMoveLines"
          />
          <UButton
            :label="t('reconciliation.viewReconciled')"
            color="neutral"
            variant="ghost"
            @click="activeTab = 'reconciled'"
          />
        </template>
      </UEmpty>

      <template v-else>
        <!-- Desktop: 2-column UTable -->
        <div class="hidden md:grid md:grid-cols-2 gap-4">
          <UCard>
            <template #header>
              <div class="flex items-center justify-between gap-2">
                <div class="flex items-center gap-2">
                  <span class="font-medium text-sm">{{ t('reconciliation.paymentsHeading') }}</span>
                  <UBadge :label="String(payments.length)" color="neutral" variant="subtle" size="xs" />
                </div>
                <span v-if="selectedPaymentsTotal > 0" class="text-xs font-medium text-primary">
                  {{ t('reconciliation.selectedAmount', { amount: formatMoney(selectedPaymentsTotal, activeCurrency) }) }}
                </span>
              </div>
            </template>

            <UTable
              :data="payments"
              :columns="paymentColumns"
              :loading="loading"
            >
              <template #select-cell="{ row }">
                <UCheckbox
                  :model-value="isPaymentSelected(row.original.id)"
                  :aria-label="`Select payment ${lineReference(row.original)}`"
                  @update:model-value="(val) => togglePayment(row.original.id, val)"
                />
              </template>
              <template #reference-cell="{ row }">
                <span class="font-medium text-sm">{{ lineReference(row.original) }}</span>
              </template>
              <template #partner-cell="{ row }">
                <span class="text-sm text-muted">{{ linePartner(row.original) }}</span>
              </template>
              <template #date-cell="{ row }">
                <span class="text-xs font-mono text-muted">{{ lineDateValue(row.original) }}</span>
              </template>
              <template #residual-cell="{ row }">
                <span class="font-medium tabular-nums">
                  {{ formatMoney(lineResidualAbs(row.original), lineCurrency(row.original)) }}
                </span>
              </template>
            </UTable>

            <p v-if="!loading && payments.length === 0" class="text-sm text-muted py-4 text-center">
              {{ t('reconciliation.noPayments') }}
            </p>
          </UCard>

          <UCard>
            <template #header>
              <div class="flex items-center justify-between gap-2">
                <div class="flex items-center gap-2">
                  <span class="font-medium text-sm">{{ t('reconciliation.invoicesHeading') }}</span>
                  <UBadge :label="String(invoices.length)" color="neutral" variant="subtle" size="xs" />
                </div>
                <span v-if="selectedInvoicesTotal > 0" class="text-xs font-medium text-primary">
                  {{ t('reconciliation.selectedAmount', { amount: formatMoney(selectedInvoicesTotal, activeCurrency) }) }}
                </span>
              </div>
            </template>

            <UTable
              :data="invoices"
              :columns="invoiceColumns"
              :loading="loading"
            >
              <template #select-cell="{ row }">
                <UCheckbox
                  :model-value="isInvoiceSelected(row.original.id)"
                  :aria-label="`Select invoice ${lineReference(row.original)}`"
                  @update:model-value="(val) => toggleInvoice(row.original.id, val)"
                />
              </template>
              <template #reference-cell="{ row }">
                <span class="font-medium text-sm">{{ lineReference(row.original) }}</span>
              </template>
              <template #partner-cell="{ row }">
                <span class="text-sm text-muted">{{ linePartner(row.original) }}</span>
              </template>
              <template #date-cell="{ row }">
                <span class="text-xs font-mono text-muted">{{ lineDateValue(row.original) }}</span>
              </template>
              <template #residual-cell="{ row }">
                <span class="font-medium tabular-nums">
                  {{ formatMoney(lineResidualAbs(row.original), lineCurrency(row.original)) }}
                </span>
              </template>
            </UTable>

            <p v-if="!loading && invoices.length === 0" class="text-sm text-muted py-4 text-center">
              {{ t('reconciliation.noInvoices') }}
            </p>
          </UCard>
        </div>

        <!-- Desktop Allocation & Reconcile Bar -->
        <UCard class="hidden md:block">
          <div class="flex flex-wrap items-end justify-between gap-4">
            <div class="flex flex-wrap items-center gap-6 text-sm">
              <div>
                <p class="text-xs text-muted">{{ t('reconciliation.paymentsSelected') }}</p>
                <p class="font-semibold tabular-nums">
                  {{ formatMoney(selectedPaymentsTotal, activeCurrency) }}
                </p>
              </div>
              <div>
                <p class="text-xs text-muted">{{ t('reconciliation.invoicesSelected') }}</p>
                <p class="font-semibold tabular-nums">
                  {{ formatMoney(selectedInvoicesTotal, activeCurrency) }}
                </p>
              </div>
              <UFormField :label="t('reconciliation.allocateAmount')" name="allocateAmount">
                <UInputNumber
                  v-model="allocateAmount"
                  :min="0"
                  :step="0.01"
                  :disabled="selectedPaymentIds.length === 0 || selectedInvoiceIds.length === 0"
                  class="w-44"
                />
              </UFormField>
            </div>

            <UButton
              :label="t('reconciliation.reconcileSelected')"
              icon="i-lucide-git-merge"
              color="primary"
              :loading="submitting"
              :disabled="!canReconcile"
              @click="openReconcileModal"
            />
          </div>
        </UCard>

        <!-- Mobile (< md): Sequential UCard Flow -->
        <div class="flex flex-col gap-4 md:hidden">
          <UCard>
            <template #header>
              <div class="flex items-center justify-between gap-2">
                <span class="font-medium text-sm">1. Select Payment / Credit</span>
                <UBadge :label="`${selectedPaymentIds.length} selected`" color="neutral" variant="subtle" size="xs" />
              </div>
            </template>

            <div v-if="loading" class="text-sm text-muted py-3">
              Loading payments...
            </div>
            <p v-else-if="payments.length === 0" class="text-sm text-muted py-2">
              No unreconciled payments or credits.
            </p>
            <div v-else class="flex flex-col gap-2">
              <div
                v-for="item in payments"
                :key="item.id"
                class="flex items-start justify-between gap-3 rounded-lg border border-default p-3"
              >
                <div class="flex items-start gap-3">
                  <UCheckbox
                    :model-value="isPaymentSelected(item.id)"
                    :aria-label="`Select payment ${lineReference(item)}`"
                    @update:model-value="(val) => togglePayment(item.id, val)"
                  />
                  <div>
                    <p class="font-medium text-sm">{{ lineReference(item) }}</p>
                    <p class="text-xs text-muted">{{ linePartner(item) }} · {{ lineDateValue(item) }}</p>
                  </div>
                </div>
                <span class="text-sm font-semibold tabular-nums">
                  {{ formatMoney(lineResidualAbs(item), lineCurrency(item)) }}
                </span>
              </div>
            </div>
          </UCard>

          <UCard>
            <template #header>
              <div class="flex items-center justify-between gap-2">
                <span class="font-medium text-sm">2. Select Open Invoice</span>
                <UBadge :label="`${selectedInvoiceIds.length} selected`" color="neutral" variant="subtle" size="xs" />
              </div>
            </template>

            <div v-if="loading" class="text-sm text-muted py-3">
              Loading open invoices...
            </div>
            <p v-else-if="invoices.length === 0" class="text-sm text-muted py-2">
              No open invoices.
            </p>
            <div v-else class="flex flex-col gap-2">
              <div
                v-for="item in invoices"
                :key="item.id"
                class="flex items-start justify-between gap-3 rounded-lg border border-default p-3"
              >
                <div class="flex items-start gap-3">
                  <UCheckbox
                    :model-value="isInvoiceSelected(item.id)"
                    :aria-label="`Select invoice ${lineReference(item)}`"
                    @update:model-value="(val) => toggleInvoice(item.id, val)"
                  />
                  <div>
                    <p class="font-medium text-sm">{{ lineReference(item) }}</p>
                    <p class="text-xs text-muted">{{ linePartner(item) }} · {{ lineDateValue(item) }}</p>
                  </div>
                </div>
                <span class="text-sm font-semibold tabular-nums">
                  {{ formatMoney(lineResidualAbs(item), lineCurrency(item)) }}
                </span>
              </div>
            </div>
          </UCard>

          <UCard>
            <template #header>
              <span class="font-medium text-sm">3. Enter Amount</span>
            </template>

            <div class="flex flex-col gap-4">
              <div class="grid grid-cols-2 gap-3 text-sm">
                <div>
                  <p class="text-xs text-muted">Payments</p>
                  <p class="font-semibold tabular-nums">
                    {{ formatMoney(selectedPaymentsTotal, activeCurrency) }}
                  </p>
                </div>
                <div>
                  <p class="text-xs text-muted">Invoices</p>
                  <p class="font-semibold tabular-nums">
                    {{ formatMoney(selectedInvoicesTotal, activeCurrency) }}
                  </p>
                </div>
              </div>

              <UFormField label="Allocate Amount" name="allocateAmountMobile">
                <UInputNumber
                  v-model="allocateAmount"
                  :min="0"
                  :step="0.01"
                  :disabled="selectedPaymentIds.length === 0 || selectedInvoiceIds.length === 0"
                  class="w-full"
                />
              </UFormField>

              <UButton
                label="Reconcile Selected"
                icon="i-lucide-git-merge"
                color="primary"
                block
                :loading="submitting"
                :disabled="!canReconcile"
                @click="openReconcileModal"
              />
            </div>
          </UCard>
        </div>
      </template>
    </template>

    <!-- Reconciled Tab (for Unreconcile) -->
    <template v-else-if="activeTab === 'reconciled'">
      <UEmpty
        v-if="!loadingReconciled && reconciledLines.length === 0"
        icon="i-lucide-history"
        title="No reconciled move lines"
        description="Matched payments and invoices will appear here if you need to unreconcile them."
      />

      <template v-else>
        <UCard class="hidden md:block">
          <UTable
            :data="reconciledLines"
            :columns="reconciledColumns"
            :loading="loadingReconciled"
          >
            <template #reference-cell="{ row }">
              <span class="font-medium text-sm">{{ lineReference(row.original) }}</span>
            </template>
            <template #partner-cell="{ row }">
              <span class="text-sm text-muted">{{ linePartner(row.original) }}</span>
            </template>
            <template #date-cell="{ row }">
              <span class="text-xs font-mono text-muted">{{ lineDateValue(row.original) }}</span>
            </template>
            <template #amount-cell="{ row }">
              <span class="font-medium tabular-nums">
                {{ formatMoney(lineOriginalAbs(row.original), lineCurrency(row.original)) }}
              </span>
            </template>
            <template #actions-cell="{ row }">
              <div class="flex justify-end">
                <UButton
                  label="Unreconcile"
                  icon="i-lucide-unlink"
                  color="warning"
                  variant="outline"
                  size="xs"
                  :loading="submitting && pendingUnreconcileLine?.id === row.original.id"
                  @click="openUnreconcileModal(row.original)"
                />
              </div>
            </template>
          </UTable>
        </UCard>

        <div class="flex flex-col gap-3 md:hidden">
          <UCard v-for="item in reconciledLines" :key="item.id">
            <div class="flex items-start justify-between gap-3">
              <div>
                <p class="font-medium text-sm">{{ lineReference(item) }}</p>
                <p class="text-xs text-muted">{{ linePartner(item) }} · {{ lineDateValue(item) }}</p>
                <p class="text-sm font-semibold tabular-nums mt-1">
                  {{ formatMoney(lineOriginalAbs(item), lineCurrency(item)) }}
                </p>
              </div>
              <UButton
                label="Unreconcile"
                icon="i-lucide-unlink"
                color="warning"
                variant="outline"
                size="xs"
                :loading="submitting && pendingUnreconcileLine?.id === item.id"
                @click="openUnreconcileModal(item)"
              />
            </div>
          </UCard>
        </div>
      </template>
    </template>

    <!-- Bank Statements Import & Matching Tab -->
    <template v-else-if="activeTab === 'bank'">
      <UCard>
        <template #header>
          <div class="flex items-center justify-between gap-2">
            <span class="font-medium text-sm">Import Bank Statement (CSV)</span>
            <span class="text-xs text-muted">Columns: Date, Description, Reference, Amount (or Debit, Credit)</span>
          </div>
        </template>
        <div class="grid grid-cols-1 md:grid-cols-5 gap-3 mb-3">
          <USelect
            v-model="stmtJournalId"
            :items="bankJournalOptions"
            value-key="value"
            label-key="label"
            placeholder="Bank Journal"
            size="sm"
            :disabled="bankJournalOptions.length === 0"
          />
          <UInput v-model="stmtRef" placeholder="Statement Ref (e.g. KBank-2026-07)" size="sm" />
          <UInput v-model="stmtDate" type="date" size="sm" />
          <UInput v-model.number="stmtBalanceStart" type="number" step="0.01" placeholder="Starting Balance" size="sm" />
          <input
            type="file"
            accept=".csv,text/csv"
            class="text-xs file:mr-2 file:py-1 file:px-2 file:rounded file:border-0 file:bg-primary/10 file:text-primary"
            @change="handleCsvFile"
          >
        </div>
        <UTextarea
          v-model="csvText"
          :rows="4"
          placeholder="Date,Description,Reference,Amount&#10;2026-07-10,Customer payment,INV/2026/0001,1070.00"
          class="w-full font-mono text-xs mb-3"
        />
        <div
          v-if="skippedCsvRows.length > 0"
          class="mb-3 rounded-md border border-warning/40 bg-warning/10 p-2.5 text-xs text-warning"
        >
          <p class="font-medium">
            Skipped {{ skippedCsvRows.length }} invalid CSV row(s):
          </p>
          <ul class="mt-1 list-disc list-inside space-y-0.5">
            <li v-for="row in skippedCsvRows.slice(0, 5)" :key="row.rowNumber">
              Row {{ row.rowNumber }}: {{ row.reason }}
            </li>
          </ul>
        </div>
        <div class="flex items-center justify-between gap-3">
          <span class="text-xs text-muted">
            Parsed: <strong>{{ parsedCsvLines.length }}</strong> lines
            <span v-if="skippedCsvRows.length > 0" class="text-warning ml-2">
              ({{ skippedCsvRows.length }} skipped)
            </span>
          </span>
          <UButton
            label="Import Statement"
            icon="i-lucide-upload"
            size="sm"
            :disabled="parsedCsvLines.length === 0 || importingBank"
            :loading="importingBank"
            @click="importBankStatement"
          />
        </div>
      </UCard>

      <UCard>
        <template #header>
          <div class="flex items-center justify-between gap-2">
            <div class="flex items-center gap-2">
              <span class="font-medium text-sm">Unreconciled Bank Statement Lines</span>
              <UBadge :label="String(bankLines.length)" color="neutral" variant="subtle" size="xs" />
            </div>
            <UButton
              label="Reload"
              icon="i-lucide-refresh-cw"
              size="xs"
              color="neutral"
              variant="outline"
              :loading="loadingBank"
              @click="loadBankData"
            />
          </div>
        </template>

        <p v-if="!loadingBank && bankLines.length === 0" class="text-sm text-muted py-4 text-center">
          No unreconciled bank statement lines. Import a CSV above to begin matching.
        </p>

        <div v-else class="divide-y divide-default">
          <div
            v-for="line in bankLines"
            :key="line.id"
            class="flex flex-wrap items-center justify-between gap-3 py-2.5 text-sm"
          >
            <div>
              <p class="font-medium">{{ line.x_name }}</p>
              <p class="text-xs text-muted">{{ line.x_date }} {{ line.x_ref ? `· ${line.x_ref}` : '' }}</p>
            </div>
            <div class="flex items-center gap-3">
              <span class="font-semibold tabular-nums">
                {{ formatMoney(line.x_amount, activeCurrency) }}
              </span>
              <UBadge
                v-if="suggestedMoveLine(line)"
                :label="`Match: ${lineReference(suggestedMoveLine(line)!)}`"
                color="success"
                variant="subtle"
                size="xs"
              />
              <UButton
                :label="suggestedMoveLine(line) ? 'Match & Reconcile' : 'Mark Reconciled'"
                size="xs"
                color="primary"
                variant="outline"
                :loading="matchingLineId === line.id"
                @click="matchBankLine(line, suggestedMoveLine(line))"
              />
            </div>
          </div>
        </div>
      </UCard>
    </template>

    <!-- Reconcile / Unreconcile Confirmation Modal -->
    <UModal
      v-model:open="confirmModalOpen"
      :title="confirmMode === 'reconcile' ? t('reconciliation.confirmReconcileTitle') : t('reconciliation.confirmUnreconcileTitle')"
      :description="confirmMode === 'reconcile'
        ? t('reconciliation.confirmReconcileDesc', { amount: formatMoney(allocateAmount, activeCurrency) })
        : t('reconciliation.confirmUnreconcileDesc', { reference: pendingUnreconcileLine ? lineReference(pendingUnreconcileLine) : '' })"
    >
      <template #body>
        <div v-if="confirmMode === 'reconcile'" class="space-y-3 text-sm">
          <div class="flex justify-between">
            <span class="text-muted">{{ t('reconciliation.paymentsSelected') }}</span>
            <span class="font-medium">{{ selectedPaymentIds.length }} ({{ formatMoney(selectedPaymentsTotal, activeCurrency) }})</span>
          </div>
          <div class="flex justify-between">
            <span class="text-muted">{{ t('reconciliation.invoicesSelected') }}</span>
            <span class="font-medium">{{ selectedInvoiceIds.length }} ({{ formatMoney(selectedInvoicesTotal, activeCurrency) }})</span>
          </div>
          <div class="flex justify-between border-t border-default pt-2">
            <span class="text-muted">{{ t('reconciliation.allocateAmount') }}</span>
            <span class="font-semibold">{{ formatMoney(allocateAmount, activeCurrency) }}</span>
          </div>
        </div>

        <div v-else-if="pendingUnreconcileLine" class="space-y-2 text-sm">
          <p>
            <strong>{{ lineReference(pendingUnreconcileLine) }}</strong>
            ({{ formatMoney(lineOriginalAbs(pendingUnreconcileLine), lineCurrency(pendingUnreconcileLine)) }})
          </p>
        </div>
      </template>

      <template #footer>
        <div class="flex justify-end gap-2 w-full">
          <UButton
            :label="t('common.cancel')"
            color="neutral"
            variant="ghost"
            :disabled="submitting"
            @click="confirmModalOpen = false"
          />
          <UButton
            :label="confirmMode === 'reconcile' ? t('reconciliation.confirmBtn') : t('reconciliation.unreconcileBtn')"
            :color="confirmMode === 'reconcile' ? 'primary' : 'warning'"
            :loading="submitting"
            @click="confirmAction"
          />
        </div>
      </template>
    </UModal>
  </div>
</template>
