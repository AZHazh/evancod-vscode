<script setup lang="ts">
import { computed } from 'vue'
import { ChevronDown } from 'lucide-vue-next'
import type { ImageViewGroup } from '@/utils/activityGrouping'
import type { GalleryImage } from '@/utils/imageAttachments'
import { useChatStore } from '@/stores/chat'
import { useVSCode } from '@/composables/useVSCode'
import InlineImageGallery from './InlineImageGallery.vue'

const props = defineProps<{ group: ImageViewGroup }>()
const chat = useChatStore()
const vscode = useVSCode()
const collapsed = computed({
  get: () => chat.isExpandedState(props.group.id),
  set: value => chat.setExpandedState(props.group.id, value),
})
const images = computed<GalleryImage[]>(() =>
  props.group.images.map(item => {
    if (item.inline) return item.inline
    const shot = item.screenshot!
    const thumbnail = chat.verificationImage(shot.id, 'thumbnail')
    return {
      name: `${shot.label} · 第 ${shot.step} 步`,
      src: thumbnail || '',
      original: chat.verificationImage(shot.id, 'original'),
      missing: thumbnail === null,
      aspectRatio: shot.width / shot.height,
      canSave: true,
    }
  })
)
const heading = computed(
  () =>
    `${props.group.diagnostic ? '过程记录' : props.group.images.every(item => item.screenshot) ? '已截取' : '共'} ${images.value.length} 张图像`
)

function request(index: number, size: 'original' | 'thumbnail') {
  const screenshot = props.group.images[index]?.screenshot
  if (screenshot) chat.requestVerificationImage(screenshot.id, size)
}

function save(index: number) {
  const screenshot = props.group.images[index]?.screenshot
  const original = images.value[index]?.original
  if (!screenshot || !original) return
  vscode.postMessage({
    type: 'image.save',
    data: {
      name: `verification-${screenshot.step}-${screenshot.id.slice(0, 8)}.png`,
      mime: screenshot.mime,
      base64: original.slice('data:image/png;base64,'.length),
    },
  })
}
</script>

<template>
  <section class="image-view-group">
    <button
      type="button"
      class="image-view-toggle"
      :aria-expanded="!collapsed"
      @click="collapsed = !collapsed"
    >
      <ChevronDown :size="13" :class="{ collapsed }" />
      <span>{{ heading }}</span>
    </button>
    <InlineImageGallery
      v-if="!collapsed"
      :images="images"
      @visible="index => request(index, 'thumbnail')"
      @active="index => request(index, 'original')"
      @save="save"
    />
  </section>
</template>

<style scoped>
.image-view-toggle {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  min-height: 26px;
  padding: 2px 0;
  color: var(--chat-color-text-secondary);
  font: inherit;
  background: transparent;
  border: 0;
  cursor: pointer;
}
.image-view-toggle:hover {
  color: var(--chat-color-text-primary);
}
.image-view-toggle:focus-visible {
  outline: 1px solid var(--vscode-focusBorder);
}
.image-view-toggle .collapsed {
  transform: rotate(-90deg);
}
</style>
