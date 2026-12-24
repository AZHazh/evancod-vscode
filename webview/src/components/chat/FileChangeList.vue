<script setup lang="ts">
import { computed } from 'vue'
import { FilePenLine } from 'lucide-vue-next'
import type { FileChange } from '@/utils/fileChanges'

const props = defineProps<{ changes: FileChange[] }>()
const emit = defineEmits<{ (event: 'open', path: string, line?: number): void }>()

const labels: Record<FileChange['kind'], string> = {
  created: '已创建',
  edited: '已编辑',
  copied: '已复制',
  moved: '已移动',
  deleted: '已删除',
}

const scrollable = computed(() => props.changes.length > 5)
const entries = computed(() => props.changes.map(change => {
  const separator = Math.max(change.path.lastIndexOf('/'), change.path.lastIndexOf('\\'))
  return {
    ...change,
    name: change.path.slice(separator + 1),
    directory: separator >= 0 ? change.path.slice(0, separator + 1) : '',
  }
}))

function handleScrollInput(event: Event) {
  if (scrollable.value) event.stopPropagation()
}
</script>

<template>
  <ul
    class="file-changes"
    :class="{ 'file-changes--scrollable': scrollable }"
    aria-label="本轮改动的文件"
    :tabindex="scrollable ? 0 : undefined"
    @wheel.passive="handleScrollInput"
    @touchstart.passive="handleScrollInput"
    @touchmove.passive="handleScrollInput"
    @keydown="handleScrollInput"
  >
    <li v-for="entry in entries" :key="entry.path">
      <button
        class="file-change"
        type="button"
        :title="entry.path"
        :disabled="entry.kind === 'deleted'"
        @click="emit('open', entry.path, entry.line)"
      >
        <span class="file-change__icon" aria-hidden="true"><FilePenLine :size="18" /></span>
        <span class="file-change__text">
          <span class="file-change__name">{{ labels[entry.kind] }} {{ entry.name }}</span>
          <span v-if="entry.directory" class="file-change__directory">{{ entry.directory }}</span>
        </span>
        <span v-if="entry.counts" class="file-change__counts">
          <span v-if="entry.counts.added" class="file-change__added">+{{ entry.counts.added }}</span>
          <span v-if="entry.counts.removed" class="file-change__removed">−{{ entry.counts.removed }}</span>
        </span>
      </button>
    </li>
  </ul>
</template>

<style scoped lang="scss">
.file-changes {
  --file-change-height: 54px;
  --file-change-gap: 6px;
  display: grid;
  gap: var(--file-change-gap);
  width: 100%;
  margin: 10px 0 0;
  padding: 0;
  list-style: none;
}

.file-changes--scrollable {
  max-height: calc(5 * var(--file-change-height) + 4 * var(--file-change-gap));
  overflow: auto;
  overscroll-behavior-y: contain;
}

.file-changes li {
  min-width: 0;
}

.file-change {
  display: flex;
  width: 100%;
  height: var(--file-change-height);
  box-sizing: border-box;
  align-items: center;
  gap: 9px;
  padding: 0 10px;
  border: 1px solid var(--chat-color-border);
  border-radius: 10px;
  background: var(--chat-color-surface-container-low);
  color: var(--chat-color-text-primary);
  text-align: left;
  font: inherit;
  cursor: pointer;

  &:enabled:hover {
    background: var(--chat-color-surface-container-high);
  }

  &:disabled {
    cursor: default;
  }
}

.file-change:focus-visible,
.file-changes:focus-visible {
  outline: 1px solid var(--vscode-focusBorder, currentColor);
  outline-offset: -2px;
}

.file-change__icon {
  display: grid;
  flex: 0 0 32px;
  height: 32px;
  place-items: center;
  border-radius: 8px;
  background: var(--chat-color-surface-container);
  color: var(--chat-color-text-secondary);
}

.file-change__text {
  display: grid;
  min-width: 0;
  flex: 1;
  gap: 2px;
}

.file-change__name,
.file-change__directory {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.file-change__name {
  font-weight: 600;
}

.file-change__directory {
  color: var(--chat-color-text-secondary);
  font-size: 11px;
}

.file-change__counts {
  display: flex;
  gap: 5px;
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}

.file-change__added {
  color: var(--vscode-gitDecoration-addedResourceForeground, var(--chat-color-success));
}

.file-change__removed {
  color: var(--vscode-gitDecoration-deletedResourceForeground, var(--chat-color-error));
}
</style>
