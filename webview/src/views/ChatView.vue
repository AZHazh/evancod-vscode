<script setup lang="ts">
import { ref, computed, watch, onMounted, onUnmounted } from 'vue'
import { ClipboardList } from 'lucide-vue-next'
import { useChatStore } from '@/stores/chat'
import { useTaskStore } from '@/stores/task'
import TopBar from '@/components/header/TopBar.vue'
import MessageList from '@/components/chat/MessageList.vue'
import PermissionDock from '@/components/chat/PermissionDock.vue'
import ChatInput from '@/components/input/ChatInput.vue'
import TaskPanel from '@/components/task/TaskPanel.vue'
import Modal from '@/components/common/Modal.vue'
import NewApiSyncModal from '@/components/provider/NewApiSyncModal.vue'
import SettingsView from './SettingsView.vue'
import { useProviderStore } from '@/stores/provider'
import { useVSCode } from '@/composables/useVSCode'
import type { SettingsSection } from '@/components/settings/SettingsMenu.vue'

const chatStore = useChatStore()
const taskStore = useTaskStore()
const providerStore = useProviderStore()
const vscode = useVSCode()
const showNewApiSyncModal = ref(false)
const showSettings = ref(false)
const settingsSection = ref<SettingsSection>('providers')
const taskPanelDismissed = ref(true)
const taskEntryRevealed = ref(false)
const newApiPreview = ref<any>(null)

// 是否显示 Task 面板
const showTaskPanel = computed(() => taskStore.stats.total > 0 && !taskPanelDismissed.value)

// 每个会话默认收起，通过边缘按钮打开当前会话的任务卡。
watch(() => taskStore.activeSessionId, () => {
  closeTaskPanel()
})
watch(() => taskStore.stats.total, (total, previousTotal) => {
  if (total === 0 || previousTotal === 0) closeTaskPanel()
})

function openTaskPanel() {
  taskPanelDismissed.value = false
}

function closeTaskPanel() {
  taskPanelDismissed.value = true
  taskEntryRevealed.value = false
}

function handleSyncNewApi() {
  newApiPreview.value = null
  vscode.postMessage({ type: 'newapi.sync.start' })
}

function handleOpenSettings() {
  providerStore.loadProviders()
  settingsSection.value = 'providers'
  showSettings.value = true
}

function openAgentWizard() {
  settingsSection.value = 'create-agent'
  showSettings.value = true
}

function handleUiMessage(event: MessageEvent) {
  const message = event.data
  if (message.type === 'newapi.sync.preview') {
    newApiPreview.value = message.data
    showNewApiSyncModal.value = true
  } else if (message.type === 'settings.open' && message.data?.section === 'create-agent') {
    openAgentWizard()
  }
}

function handleSyncClose() {
  showNewApiSyncModal.value = false
  newApiPreview.value = null
}

onMounted(() => {
  chatStore.initialize()
  providerStore.initialize()
  window.addEventListener('message', handleUiMessage)
  window.addEventListener('evancod:open-agent-wizard', openAgentWizard)
  // 请求初始任务列表
  taskStore.fetchTasks()
})

onUnmounted(() => {
  window.removeEventListener('message', handleUiMessage)
  window.removeEventListener('evancod:open-agent-wizard', openAgentWizard)
})
</script>

<template>
  <div class="chat-view">
    <TopBar @sync-new-api="handleSyncNewApi" @open-settings="handleOpenSettings" />
    <div class="chat-view__conversation">
      <MessageList class="chat-view__messages" />
      <Transition name="task-entry" appear>
        <div v-if="taskStore.stats.total > 0 && !showTaskPanel" class="chat-view__task-launcher">
          <button
            class="task-trigger"
            :class="{ 'is-revealed': taskEntryRevealed }"
            type="button"
            :title="`任务面板（${taskStore.stats.total}）`"
            :aria-label="`打开任务面板，共 ${taskStore.stats.total} 项任务`"
            :aria-expanded="showTaskPanel"
            aria-controls="chat-task-panel"
            @pointerenter="taskEntryRevealed = true"
            @pointerleave="taskEntryRevealed = false"
            @focus="taskEntryRevealed = true"
            @blur="taskEntryRevealed = false"
            @click="openTaskPanel"
          >
            <span class="task-trigger__handle" aria-hidden="true" />
            <span class="task-trigger__content" aria-hidden="true">
              <ClipboardList />
              <span class="task-trigger__count">
                {{ taskStore.stats.total > 99 ? '99+' : taskStore.stats.total }}
              </span>
            </span>
          </button>
        </div>
      </Transition>
    </div>

    <!-- 输入框上方共享同一层，授权卡片覆盖任务面板而不叠加占用高度。 -->
    <div class="chat-view__panels">
      <Transition name="task-panel" appear>
        <div v-if="showTaskPanel" class="task-panel-slot">
          <div class="task-panel-clip">
            <TaskPanel
              id="chat-task-panel"
              class="task-panel-inline"
              @close="closeTaskPanel"
            />
          </div>
        </div>
      </Transition>
      <PermissionDock />
    </div>
    <ChatInput />

    <Modal v-model="showSettings" title="设置" size="large" :show-footer="false">
      <SettingsView :initial-section="settingsSection" />
    </Modal>

    <NewApiSyncModal
      :show="showNewApiSyncModal"
      :preview="newApiPreview"
      @close="handleSyncClose"
      @success="handleSyncClose"
    />
  </div>
</template>

<style scoped lang="scss">
.chat-view {
  display: flex;
  flex-direction: column;
  height: 100vh;
  overflow: hidden;
  position: relative;
}

.chat-view__panels {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  flex: 0 0 auto;
  min-width: 0;
  isolation: isolate;
}

.chat-view__conversation {
  position: relative;
  display: flex;
  flex: 1;
  min-height: 0;
  overflow: hidden;
  background: var(--chat-color-background);
  isolation: isolate;
}

.chat-view__task-launcher {
  position: absolute;
  top: 50%;
  right: 0;
  z-index: 40;
  transform: translateY(-50%);
  pointer-events: none;
}

.chat-view__messages {
  min-width: 0;
}

.task-trigger {
  --task-accent: var(--vscode-textLink-foreground, var(--chat-color-primary));

  position: relative;
  display: flex;
  width: 20px;
  height: 44px;
  align-items: center;
  justify-content: center;
  padding: 0;
  border: 1px solid color-mix(in srgb, var(--task-accent) 35%, var(--chat-color-border));
  border-right: 0;
  border-radius: 14px 0 0 14px;
  background: var(--chat-color-surface-container-high);
  color: var(--chat-color-text-primary);
  box-shadow: -4px 4px 18px rgba(0, 0, 0, 0.18);
  font: inherit;
  font-size: 11px;
  line-height: 1;
  cursor: pointer;
  pointer-events: auto;
  transition:
    width 320ms cubic-bezier(0.22, 1, 0.36, 1),
    height 420ms cubic-bezier(0.22, 1, 0.36, 1),
    background-color 200ms ease,
    border-color 200ms ease,
    color 200ms ease;

  &.is-revealed {
    width: 40px;
    height: 78px;

    .task-trigger__handle {
      opacity: 0;
    }

    .task-trigger__content {
      opacity: 1;
      transform: translateY(0);
    }
  }

  &.is-revealed {
    border-color: color-mix(in srgb, var(--task-accent) 55%, var(--chat-color-border));
    background: color-mix(
      in srgb,
      var(--task-accent) 10%,
      var(--chat-color-surface-container-low)
    );
    color: var(--task-accent);
  }

  &:focus-visible {
    outline: 2px solid var(--vscode-focusBorder, var(--task-accent));
    outline-offset: -3px;
  }

  svg {
    width: 18px;
    height: 18px;
  }
}

.task-trigger__handle {
  position: absolute;
  left: 8px;
  width: 3px;
  height: 14px;
  border-radius: 999px;
  background: var(--task-accent);
  opacity: 0.8;
  transition: opacity 180ms ease;
}

.task-trigger__content {
  display: inline-flex;
  flex: 0 0 38px;
  flex-direction: column;
  align-items: center;
  gap: 7px;
  opacity: 0;
  transform: translateY(6px);
  transition: opacity 220ms ease, transform 360ms cubic-bezier(0.22, 1, 0.36, 1);
}

.task-trigger__count {
  min-width: 18px;
  padding: 3px;
  border-radius: 6px;
  background: color-mix(in srgb, currentColor 10%, transparent);
  font-size: 10px;
  font-variant-numeric: tabular-nums;
}

.task-panel-slot {
  display: grid;
  grid-area: 1 / 1;
  grid-template-rows: 1fr;
  min-width: 0;
}

.task-panel-clip {
  min-height: 0;
  overflow: hidden;
}

.task-panel-inline {
  width: min(70%, 980px);
  min-width: 0;
  margin: 0 auto 8px;
  overflow: hidden;
}

.task-entry-enter-active {
  transition: opacity 240ms ease, transform 240ms cubic-bezier(0.16, 1, 0.3, 1);
}

.task-entry-leave-active {
  pointer-events: none;
  transition: opacity 160ms ease, transform 160ms ease;
}

.task-entry-leave-active .task-trigger {
  pointer-events: none;
}

.task-panel-enter-active,
.task-panel-leave-active {
  transition:
    grid-template-rows 360ms cubic-bezier(0.22, 1, 0.36, 1),
    opacity 240ms ease,
    transform 360ms cubic-bezier(0.22, 1, 0.36, 1);
}

.task-panel-leave-active {
  pointer-events: none;
}

.task-entry-enter-from,
.task-entry-leave-to {
  opacity: 0;
  transform: translateY(calc(-50% + 8px));
}

.task-panel-enter-from,
.task-panel-leave-to {
  opacity: 0;
  grid-template-rows: 0fr;
  transform: translateY(10px);
}

@media (prefers-reduced-motion: reduce) {
  .task-entry-enter-active,
  .task-entry-leave-active,
  .task-panel-enter-active,
  .task-panel-leave-active,
  .task-trigger,
  .task-trigger__handle,
  .task-trigger__content {
    transition-duration: 1ms;
  }

  .task-entry-enter-from,
  .task-entry-leave-to {
    transform: translateY(-50%);
  }

  .task-panel-enter-from,
  .task-panel-leave-to {
    transform: none;
  }
}
</style>
