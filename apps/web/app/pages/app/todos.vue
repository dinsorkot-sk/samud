<script setup lang="ts">
import { localDay } from '~/utils/localDay';

definePageMeta({ layout: 'app', middleware: ['auth', 'company-context'] });

interface Todo { id: number; summary: string; date: string; state: 'overdue' | 'today' | 'planned'; record: string | null; model: string; recordId: number; action: string | null }
const { t, get, post, messageOf, day, activeCompany } = useAutomation();
useSeoMeta({ title: () => `${t('todos.title')} — SAMUD ERP` });
const toast = useToast();

const todos = ref<Todo[]>([]);
const loading = ref(true);
const error = ref('');
const busy = ref<Set<number>>(new Set());
let run = 0;

async function load(): Promise<void> {
  const mine = ++run;
  loading.value = true;
  error.value = '';
  try {
    const answer = await get<{ todos: Todo[] }>('todos');
    if (mine === run) todos.value = answer.todos;
  } catch (cause) {
    if (mine === run) error.value = messageOf(cause);
  } finally {
    if (mine === run) loading.value = false;
  }
}
onMounted(load);
watch(activeCompany, load);

async function done(todo: Todo): Promise<void> {
  if (busy.value.has(todo.id)) return;
  busy.value = new Set(busy.value).add(todo.id);
  try {
    await post(`todos/${todo.id}/done`);
    todos.value = todos.value.filter((item) => item.id !== todo.id);
    toast.add({ title: t('todos.marked', { name: todo.summary }), color: 'success' });
  } catch (cause) {
    toast.add({ title: messageOf(cause), color: 'error' });
  } finally {
    const left = new Set(busy.value);
    left.delete(todo.id);
    busy.value = left;
  }
}
const groups = computed(() => {
  const today = localDay();
  const stateOf = (todo: Todo) => (todo.date < today ? 'overdue' as const : todo.date === today ? 'today' as const : 'planned' as const);
  return (['overdue', 'today', 'planned'] as const).map((state) => ({ state, items: todos.value.filter((todo) => stateOf(todo) === state) })).filter((group) => group.items.length);
});
</script>

<template>
  <div class="mx-auto flex w-full max-w-3xl flex-col gap-5 p-4 sm:p-6">
    <div class="flex items-start justify-between gap-3">
      <div>
        <h1 class="text-2xl font-semibold tracking-tight">{{ t('todos.title') }}</h1>
        <p class="text-sm text-muted">{{ t('todos.subtitle') }}</p>
      </div>
      <UButton icon="i-lucide-refresh-cw" color="neutral" variant="ghost" :loading="loading" :aria-label="t('todos.refresh')" @click="load" />
    </div>
    <UAlert v-if="error" color="error" variant="subtle" icon="i-lucide-circle-alert" :description="error" role="alert" />
    <div v-if="loading && !todos.length" class="space-y-2"><USkeleton v-for="n in 3" :key="n" class="h-16" /></div>
    <div v-else-if="!todos.length && !error" class="rounded-xl border border-dashed border-default p-10 text-center">
      <UIcon name="i-lucide-circle-check-big" class="size-8 text-success" />
      <p class="mt-2 font-medium">{{ t('todos.empty') }}</p>
      <p class="mt-1 text-sm text-muted">{{ t('todos.emptyText') }}</p>
    </div>
    <section v-for="group in groups" :key="group.state">
      <h2 class="mb-2 text-sm font-semibold" :class="group.state === 'overdue' ? 'text-error' : 'text-muted'">{{ t(`todos.${group.state}`) }} ({{ group.items.length }})</h2>
      <ul class="divide-y divide-default overflow-hidden rounded-xl border border-default bg-default">
        <li v-for="todo in group.items" :key="todo.id" class="flex items-center gap-3 p-3.5">
          <div class="min-w-0 flex-1">
            <p class="break-words font-medium">{{ todo.summary }}</p>
            <p class="text-xs text-muted">
              <NuxtLink v-if="todo.action && todo.record" :to="`/app/${todo.action}/${todo.recordId}`" class="text-primary hover:underline">{{ todo.record }}</NuxtLink>
              <span v-else-if="todo.record">{{ todo.record }}</span>
              <span v-if="group.state !== 'today'"><template v-if="todo.record"> · </template>{{ t('todos.due', { date: day(todo.date) }) }}</span>
            </p>
          </div>
          <UButton :label="t('todos.done')" icon="i-lucide-check" color="neutral" variant="outline" size="sm" :loading="busy.has(todo.id)" :aria-label="t('todos.markDone', { name: todo.summary })" @click="done(todo)" />
        </li>
      </ul>
    </section>
  </div>
</template>
