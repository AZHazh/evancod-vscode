<script setup lang="ts">
import { ref, onMounted, onUnmounted } from 'vue'
import { useChatStore } from '@/stores/chat'
import { useTaskStore } from '@/stores/task'
import TopBar from '@/components/header/TopBar.vue'
import MessageList from '@/components/chat/MessageList.vue'
import PermissionDock from '@/components/chat/PermissionDock.vue'
import ChatInput from '@/components/input/ChatInput.vue'
import TaskPanelDock from '@/components/task/TaskPanelDock.vue'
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
const chatViewElement = ref<HTMLElement | null>(null)
const conversationBodyElement = ref<HTMLElement | null>(null)
const newApiPreview = ref<any>(null)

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
  <div ref="chatViewElement" class="chat-view">
    <TopBar @sync-new-api="handleSyncNewApi" @open-settings="handleOpenSettings" />
    <div ref="conversationBodyElement" class="chat-view__body">
      <div class="chat-view__conversation">
        <MessageList class="chat-view__messages" />
      </div>

      <!-- 输入框上方共享同一层，授权卡片覆盖任务面板而不叠加占用高度。 -->
      <div class="chat-view__panels">
        <TaskPanelDock :overlay-target="chatViewElement" :drag-boundary="conversationBodyElement" />
        <PermissionDock />
      </div>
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

// 拖动边界包含消息和卡片，避免卡片展开时缩小边界、改写小球位置。
.chat-view__body {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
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

.chat-view__messages {
  min-width: 0;
}
</style>
