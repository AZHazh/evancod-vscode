<script setup lang="ts">
import { computed, ref, onMounted } from 'vue'
import { Check, ChevronDown, ClipboardList, LoaderCircle, RefreshCw, X } from 'lucide-vue-next'
import { useTaskStore } from '../../stores/task'

const emit = defineEmits<{ close: [] }>()
const taskStore = useTaskStore()
const loading = ref(false)
const collapsed = ref(false)

// 已提交完成、正在等待最终复核的任务也代表实际工作已经完成，
// 否则复核阶段会从 N/N 突然显示成 0/N，折叠后尤其像进度停滞。
const completedCount = computed(
  () => taskStore.tasks.filter(task => task.status === 'completed').length
)
const totalCount = computed(() => taskStore.stats.total)
const isReviewing = computed(() =>
  taskStore.tasks.some(task => task.completion?.state === 'reviewing')
)
const isExecuting = computed(() =>
  taskStore.tasks.some(task => task.status === 'in_progress')
)
const progressPercent = computed(() => {
  if (totalCount.value === 0) return 0
  // 当前执行项按半格展示，让首个长任务执行时进度条也能产生可见变化。
  const activeCredit = isExecuting.value && completedCount.value < totalCount.value ? 0.5 : 0
  return Math.round(((completedCount.value + activeCredit) / totalCount.value) * 100)
})
const progressStatus = computed(() => {
  if (isReviewing.value) return 'reviewing'
  if (isExecuting.value) return 'executing'
  if (totalCount.value > 0 && completedCount.value === totalCount.value) return 'completed'
  return 'idle'
})

onMounted(() => {
  handleRefresh()
})

async function handleRefresh() {
  loading.value = true
  await taskStore.fetchTasks()
  setTimeout(() => {
    loading.value = false
  }, 300)
}

function taskLabel(task: { id: string; subject: string }) {
  const numericId = task.id.match(/\d+/)?.[0] || task.id
  return `#${numericId} ${task.subject}`
}
</script>

<template>
  <div class="task-panel">
    <div class="panel-header">
      <div class="header-left">
        <div class="title-badge"><ClipboardList class="title-icon" /></div>
        <span class="panel-title">任务</span>
        <div class="progress-track" :class="`status-${progressStatus}`">
          <div class="progress-fill" :style="{ width: `${progressPercent}%` }" />
        </div>
        <span class="progress-text">{{ completedCount }}/{{ totalCount }}</span>
        <button class="icon-button" type="button" @click="collapsed = !collapsed" aria-label="折叠任务面板">
          <ChevronDown class="chevron" :class="{ collapsed }" />
        </button>
      </div>

      <div class="header-actions">
        <button class="icon-button" type="button" :class="{ spinning: loading }" @click="handleRefresh" aria-label="刷新任务">
          <RefreshCw />
        </button>
        <button class="close-button" type="button" @click="emit('close')" aria-label="关闭任务面板">
          <X />
        </button>
      </div>
    </div>

    <div v-if="!collapsed" class="panel-content">
      <div v-if="taskStore.tasks.length > 0" class="task-rows">
        <div
          v-for="task in taskStore.tasks"
          :key="task.id"
          class="task-row"
          :class="[`status-${task.status}`, { 'state-reviewing': task.completion?.state === 'reviewing' }]"
        >
          <span class="status-dot">
            <LoaderCircle v-if="task.completion?.state === 'reviewing'" class="reviewing-icon" />
            <Check v-else-if="task.status === 'completed'" />
          </span>
          <span class="task-text">{{ taskLabel(task) }}</span>
        </div>
      </div>

      <div v-else class="empty-state">暂无任务</div>
    </div>
  </div>
</template>

<style scoped>
.task-panel {
  height: auto;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background: var(--color-surface);
  border: 1px solid color-mix(in srgb, var(--color-border) 70%, transparent);
  border-radius: 14px;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.18);
}

.panel-header {
  min-height: 48px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 0 14px;
  background: var(--color-surface-container);
  border-bottom: 1px solid color-mix(in srgb, var(--color-border) 45%, transparent);
}

.header-left,
.header-actions {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}

.header-left { flex: 1; }
.header-actions { flex-shrink: 0; }

.title-badge {
  width: 30px;
  height: 30px;
  display: grid;
  place-items: center;
  flex: 0 0 auto;
  border-radius: 14px;
  background: color-mix(in srgb, var(--color-primary) 15%, var(--color-surface));
  color: var(--vscode-textLink-foreground, var(--color-primary));
}

.title-icon {
  width: 18px;
  height: 18px;
}

.panel-title {
  font-size: 16px;
  font-weight: 800;
  color: var(--color-text-primary);
  white-space: nowrap;
}

.progress-track {
  position: relative;
  width: min(220px, 20vw);
  min-width: 20px;
  height: 8px;
  overflow: hidden;
  border-radius: 999px;
  background: color-mix(in srgb, var(--color-text-secondary) 20%, var(--color-surface));
}

.progress-fill {
  height: 100%;
  border-radius: inherit;
  background: #7ee08f;
  transition:
    width 180ms ease,
    background-color 180ms ease;
}

.progress-track.status-executing .progress-fill,
.progress-track.status-reviewing .progress-fill {
  background: var(--vscode-charts-yellow, #cca700);
}

.progress-text {
  font-size: 13px;
  color: var(--color-text-secondary);
  white-space: nowrap;
}

.icon-button,
.close-button {
  border: 0;
  padding: 0;
  display: inline-grid;
  place-items: center;
  background: transparent;
  color: var(--color-text-secondary);
  cursor: pointer;
}

.icon-button:hover,
.close-button:hover {
  color: var(--color-text-primary);
}

.icon-button svg {
  width: 18px;
  height: 18px;
}

.close-button svg {
  width: 20px;
  height: 20px;
}

.chevron {
  transition: transform 160ms ease;
}

.chevron.collapsed {
  transform: rotate(-90deg);
}

.spinning svg {
  animation: spin 1s linear infinite;
}

@keyframes spin { to { transform: rotate(360deg); } }

.panel-content {
  max-height: 220px;
  overflow-y: auto;
  padding: 10px 18px 12px;
}

.task-rows {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.task-row {
  display: flex;
  align-items: center;
  gap: 10px;
  min-height: 28px;
  color: var(--color-text-secondary);
  font-size: 13px;
  line-height: 1.35;
}

.task-row.status-completed:not(.state-reviewing) .task-text {
  text-decoration: line-through;
  opacity: 0.7;
}

.reviewing-icon {
  animation: spin 1s linear infinite;
}

.task-row.state-reviewing .status-dot {
  background: var(--vscode-charts-yellow, #cca700);
}

.status-dot {
  width: 22px;
  height: 22px;
  display: grid;
  place-items: center;
  flex: 0 0 auto;
  border-radius: 50%;
  background: #353331;
  color: #101010;
}

.status-completed .status-dot {
  background: #82e391;
}

.status-in_progress .status-dot {
  background: var(--vscode-charts-blue, #3794ff);
}

.status-pending .status-dot {
  background: #5a5550;
}

.status-dot svg {
  width: 14px;
  height: 14px;
  stroke-width: 4;
}

.task-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.empty-state {
  padding: 36px 0;
  color: #9f9691;
  font-size: 13px;
}
</style>
