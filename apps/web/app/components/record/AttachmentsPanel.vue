<script setup lang="ts">
interface AttachmentRow {
  id: number;
  model: string;
  record_id: number;
  name: string;
  mimetype: string;
  uid: number;
  created_at: string;
}

const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

const props = defineProps<{
  model: string;
  recordId: number;
}>();

const emit = defineEmits<{
  changed: [];
}>();

const api = useApi();
const auth = useAuthStore();
const toast = useToast();
const config = useRuntimeConfig();
const { tenant } = useTenantResolver();
const { formatDate } = useFormatters();

const loading = ref(false);
const uploading = ref(false);
const downloadingId = ref<number | null>(null);
const deleting = ref(false);
const loadError = ref<string | null>(null);
const uploadError = ref<string | null>(null);
const attachments = ref<AttachmentRow[]>([]);

const fileInputRef = ref<HTMLInputElement | null>(null);
const deleteModalOpen = ref(false);
const pendingDelete = ref<AttachmentRow | null>(null);

function isPreviewable(mimetype: string): boolean {
  return (
    mimetype.startsWith('image/')
    || mimetype === 'application/pdf'
    || mimetype.startsWith('text/')
  );
}

function fileIcon(mimetype: string): string {
  if (mimetype.startsWith('image/')) return 'i-lucide-image';
  if (mimetype === 'application/pdf') return 'i-lucide-file-text';
  return 'i-lucide-paperclip';
}

async function loadAttachments(): Promise<void> {
  if (!props.model || !props.recordId) return;
  loading.value = true;
  loadError.value = null;
  try {
    const res = await api.get<{ attachments: AttachmentRow[] }>(
      `/attachments/${props.model}/${props.recordId}`,
    );
    attachments.value = res.attachments ?? [];
  } catch (err: unknown) {
    loadError.value = err instanceof Error ? err.message : 'Unable to load attachments.';
  } finally {
    loading.value = false;
  }
}

function triggerFilePicker(): void {
  uploadError.value = null;
  fileInputRef.value?.click();
}

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      const commaIdx = result.indexOf(',');
      resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : result);
    };
    reader.onerror = () => reject(new Error('Unable to read selected file.'));
    reader.readAsDataURL(file);
  });
}

async function onFileSelected(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  input.value = '';
  if (!file) return;

  uploadError.value = null;
  if (file.size > MAX_ATTACHMENT_BYTES) {
    uploadError.value = `'${file.name}' exceeds the 10 MB limit.`;
    return;
  }

  uploading.value = true;
  try {
    const contentBase64 = await readFileAsBase64(file);
    await api.post<{ id: number }>(`/attachments/${props.model}/${props.recordId}`, {
      name: file.name,
      mimeType: file.type || 'application/octet-stream',
      contentBase64,
    });
    toast.add({ title: `Uploaded ${file.name}`, color: 'success' });
    await loadAttachments();
    emit('changed');
  } catch (err: unknown) {
    uploadError.value = err instanceof Error ? err.message : 'Unable to upload attachment.';
  } finally {
    uploading.value = false;
  }
}

async function fetchAttachmentBlob(attachmentId: number): Promise<Blob> {
  const baseURL = String(config.public.apiBase || '/api');
  const headers: Record<string, string> = {};
  if (auth.token.value) headers.Authorization = `Bearer ${auth.token.value}`;
  if (tenant.value) headers['x-samud-tenant'] = tenant.value;

  return $fetch<Blob>(`/attachments/${attachmentId}/download`, {
    baseURL,
    method: 'GET',
    headers,
    responseType: 'blob',
  });
}

async function handleDownload(att: AttachmentRow, preview = false): Promise<void> {
  downloadingId.value = att.id;
  try {
    const blob = await fetchAttachmentBlob(att.id);
    const typedBlob = blob.type ? blob : new Blob([blob], { type: att.mimetype || 'application/octet-stream' });
    const url = URL.createObjectURL(typedBlob);
    if (preview) {
      const opened = window.open(url, '_blank', 'noopener');
      if (!opened) {
        const link = document.createElement('a');
        link.href = url;
        link.download = att.name;
        link.click();
      }
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } else {
      const link = document.createElement('a');
      link.href = url;
      link.download = att.name;
      link.click();
      URL.revokeObjectURL(url);
    }
  } catch (err: unknown) {
    toast.add({
      title: 'Download failed',
      description: err instanceof Error ? err.message : 'Unable to download attachment.',
      color: 'error',
    });
  } finally {
    downloadingId.value = null;
  }
}

function confirmDelete(att: AttachmentRow): void {
  pendingDelete.value = att;
  deleteModalOpen.value = true;
}

async function executeDelete(): Promise<void> {
  if (!pendingDelete.value) return;
  deleting.value = true;
  const target = pendingDelete.value;
  try {
    await api.post(`/attachments/${target.id}/delete`, {});
    deleteModalOpen.value = false;
    pendingDelete.value = null;
    toast.add({ title: `Deleted ${target.name}`, color: 'success' });
    await loadAttachments();
    emit('changed');
  } catch (err: unknown) {
    toast.add({
      title: 'Delete failed',
      description: err instanceof Error ? err.message : 'Unable to delete attachment.',
      color: 'error',
    });
  } finally {
    deleting.value = false;
  }
}

watch(
  () => [props.model, props.recordId] as const,
  () => {
    void loadAttachments();
  },
  { immediate: true },
);

defineExpose({
  refresh: loadAttachments,
  count: computed(() => attachments.value.length),
});
</script>

<template>
  <div class="flex flex-col gap-4">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <p class="text-xs text-muted">
        Attach supporting documents, receipts, or images (max 10 MB per file).
      </p>
      <div class="flex items-center gap-2">
        <input
          ref="fileInputRef"
          type="file"
          class="sr-only"
          aria-label="Choose file to upload"
          @change="onFileSelected"
        >
        <UButton
          icon="i-lucide-refresh-cw"
          aria-label="Refresh attachments"
          size="xs"
          color="neutral"
          variant="ghost"
          :loading="loading"
          @click="loadAttachments"
        />
        <UButton
          label="Upload File"
          icon="i-lucide-upload"
          size="sm"
          color="primary"
          variant="soft"
          :loading="uploading"
          @click="triggerFilePicker"
        />
      </div>
    </div>

    <UAlert
      v-if="uploadError"
      color="error"
      variant="subtle"
      icon="i-lucide-alert-triangle"
      title="Upload error"
      :description="uploadError"
    />

    <UAlert
      v-if="loadError"
      color="error"
      variant="subtle"
      icon="i-lucide-alert-circle"
      title="Failed to load attachments"
      :description="loadError"
    >
      <template #actions>
        <UButton
          label="Retry"
          color="error"
          variant="outline"
          size="xs"
          @click="loadAttachments"
        />
      </template>
    </UAlert>

    <div v-else-if="loading && attachments.length === 0" class="py-6 text-center text-sm text-muted">
      Loading attachments...
    </div>

    <UEmpty
      v-else-if="attachments.length === 0"
      icon="i-lucide-paperclip"
      title="No attachments yet"
      description="Upload a file to attach it to this record."
    />

    <ul v-else class="flex flex-col gap-2 divide-y divide-default">
      <li
        v-for="att in attachments"
        :key="att.id"
        class="pt-2.5 first:pt-0 flex flex-wrap items-center justify-between gap-2"
      >
        <div class="flex items-center gap-2.5 min-w-0">
          <UIcon :name="fileIcon(att.mimetype)" class="size-4 text-muted shrink-0" />
          <div class="min-w-0">
            <p class="text-sm font-medium truncate">
              {{ att.name }}
            </p>
            <p class="text-xs text-muted">
              {{ att.mimetype }} · {{ formatDate(att.created_at, 'th-TH') }}
            </p>
          </div>
        </div>

        <div class="flex items-center gap-1 shrink-0">
          <UButton
            v-if="isPreviewable(att.mimetype)"
            label="Preview"
            icon="i-lucide-eye"
            size="xs"
            color="neutral"
            variant="ghost"
            :loading="downloadingId === att.id"
            :disabled="downloadingId !== null"
            @click="handleDownload(att, true)"
          />
          <UButton
            label="Download"
            icon="i-lucide-download"
            size="xs"
            color="neutral"
            variant="ghost"
            :loading="downloadingId === att.id"
            :disabled="downloadingId !== null"
            @click="handleDownload(att, false)"
          />
          <UButton
            icon="i-lucide-trash-2"
            :aria-label="`Delete ${att.name}`"
            size="xs"
            color="error"
            variant="ghost"
            :disabled="deleting"
            @click="confirmDelete(att)"
          />
        </div>
      </li>
    </ul>

    <UModal
      v-model:open="deleteModalOpen"
      title="Delete Attachment"
      :description="`Are you sure you want to delete '${pendingDelete?.name || 'this attachment'}'? This action cannot be undone.`"
    >
      <template #footer>
        <div class="flex justify-end gap-2 w-full">
          <UButton
            label="Cancel"
            color="neutral"
            variant="ghost"
            :disabled="deleting"
            @click="deleteModalOpen = false"
          />
          <UButton
            label="Delete"
            icon="i-lucide-trash-2"
            color="error"
            :loading="deleting"
            @click="executeDelete"
          />
        </div>
      </template>
    </UModal>
  </div>
</template>
