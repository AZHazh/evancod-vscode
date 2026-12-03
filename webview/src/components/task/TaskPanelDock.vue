<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from 'vue'
import { ClipboardList } from 'lucide-vue-next'
import { useChatStore } from '@/stores/chat'
import { useTaskStore } from '@/stores/task'
import { playTaskSuction } from '@/utils/taskSuction'
import TaskPanel from './TaskPanel.vue'

const props = defineProps<{
  overlayTarget: HTMLElement | null
  dragBoundary: HTMLElement | null
}>()
const taskStore = useTaskStore()
const chatStore = useChatStore()
const slot = ref<HTMLElement | null>(null)
const canvas = ref<HTMLCanvasElement | null>(null)
const orb = ref<HTMLButtonElement | null>(null)
const phase = ref<'expanded' | 'preparing' | 'absorbing' | 'collapsed'>('expanded')
const position = ref({ x: 0, y: 0 })
const dragging = ref(false)
const showPanel = computed(() => taskStore.stats.total > 0 && phase.value !== 'collapsed')
const showOrb = computed(() => taskStore.stats.total > 0 && phase.value !== 'expanded')
const isRunning = computed(
  () => taskStore.stats.inProgress > 0 && chatStore.chatState === 'thinking'
)
const statusLabel = computed(() => {
  if (isRunning.value) return '任务运行中'
  if (chatStore.chatState === 'waiting_permission') return '等待授权'
  if (chatStore.chatState === 'waiting_interaction') return '等待回复'
  if (taskStore.stats.completed === taskStore.stats.total) return '任务已完成'
  if (taskStore.stats.inProgress > 0) return '任务已暂停'
  return '等待执行'
})

let controller: AbortController | null = null
let resizeObserver: ResizeObserver | undefined
let hasPosition = false
let ignoreClickUntil = 0
let drag: {
  pointerId: number
  startX: number
  startY: number
  originX: number
  originY: number
  moved: boolean
} | null = null

function placeOrb(x = position.value.x, y = position.value.y) {
  const boundary = props.dragBoundary?.getBoundingClientRect()
  const root = props.overlayTarget?.getBoundingClientRect()
  if (!boundary || !root) return
  const margin = 30 // 36px 球体，加上外环与边缘留白。
  const left = boundary.left - root.left
  const top = boundary.top - root.top
  const insetX = Math.min(margin, boundary.width / 2)
  const insetY = Math.min(margin, boundary.height / 2)
  if (!hasPosition) {
    x = left + boundary.width - insetX
    y = top + Math.max(insetY, boundary.height * 0.6)
  }
  position.value = {
    x: Math.max(left + insetX, Math.min(left + boundary.width - insetX, x)),
    y: Math.max(top + insetY, Math.min(top + boundary.height - insetY, y)),
  }
}

function cancelSuction() {
  controller?.abort()
  controller = null
}

function finishCollapse() {
  phase.value = 'collapsed'
  void nextTick(() => {
    if (!drag) orb.value?.focus({ preventScroll: true })
  })
}

async function closePanel() {
  if (phase.value !== 'expanded') return
  const panel = slot.value?.querySelector<HTMLElement>('.task-panel')
  if (!panel) return
  // 用户在展开过程中立即关闭时，先固定面板几何，防止快照随高度过渡错位。
  slot.value?.getAnimations().forEach(animation => animation.finish())
  phase.value = 'preparing'
  await nextTick()
  if (phase.value !== 'preparing' || !panel.isConnected) return
  placeOrb()
  hasPosition = true
  const surface = canvas.value
  if (!surface || window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
    finishCollapse()
    return
  }
  const activeController = new AbortController()
  controller = activeController
  try {
    await playTaskSuction({
      panel,
      canvas: surface,
      signal: activeController.signal,
      getSink: () => {
        const root = props.overlayTarget!.getBoundingClientRect()
        return { x: root.left + position.value.x, y: root.top + position.value.y }
      },
      onReady: () => {
        phase.value = 'absorbing'
      },
    })
  } catch (error) {
    // 不支持快照的环境仍可收起、展开任务，不让动画阻断操作。
    if (!activeController.signal.aborted) console.warn('任务面板吸入动画不可用', error)
  } finally {
    if (controller === activeController) {
      controller = null
      finishCollapse()
    }
  }
}

function openPanel(event: MouseEvent) {
  if (phase.value !== 'collapsed') return
  if (event.detail > 0 && performance.now() < ignoreClickUntil) return
  phase.value = 'expanded'
  void nextTick(() => {
    slot.value
      ?.querySelector<HTMLButtonElement>('[aria-label="关闭任务面板"]')
      ?.focus({ preventScroll: true })
  })
}

function startDrag(event: PointerEvent) {
  if (event.button !== 0 || !event.isPrimary) return
  drag = {
    pointerId: event.pointerId,
    startX: event.clientX,
    startY: event.clientY,
    originX: position.value.x,
    originY: position.value.y,
    moved: false,
  }
  orb.value?.setPointerCapture(event.pointerId)
}

function moveDrag(event: PointerEvent) {
  if (!drag || event.pointerId !== drag.pointerId) return
  const dx = event.clientX - drag.startX
  const dy = event.clientY - drag.startY
  if (!drag.moved && Math.hypot(dx, dy) < 5) return
  drag.moved = true
  dragging.value = true
  hasPosition = true
  placeOrb(drag.originX + dx, drag.originY + dy)
  event.preventDefault()
}

function finishDrag(event?: PointerEvent) {
  if (!drag || (event && event.pointerId !== drag.pointerId)) return
  const { pointerId, moved } = drag
  drag = null
  dragging.value = false
  if (moved) ignoreClickUntil = performance.now() + 350
  if (orb.value?.hasPointerCapture(pointerId)) orb.value.releasePointerCapture(pointerId)
}

function handleResize() {
  finishDrag()
  // 布局变化后旧快照失效，直接完成收起，并把小球约束回新的对话区域。
  if (controller) {
    cancelSuction()
    finishCollapse()
  }
  placeOrb()
}

watch(
  () => [taskStore.activeSessionId, taskStore.stats.total] as const,
  ([sessionId, total], previous) => {
    const sessionChanged = sessionId !== previous?.[0]
    if (sessionChanged || total === 0 || previous?.[1] === 0) {
      cancelSuction()
      finishDrag()
      phase.value = 'expanded'
      if (sessionChanged) hasPosition = false
    }
  },
  { immediate: true }
)

watch(
  () => props.dragBoundary,
  (boundary, previous) => {
    if (previous) resizeObserver?.unobserve(previous)
    if (boundary) resizeObserver?.observe(boundary)
  }
)

onMounted(() => {
  resizeObserver = new ResizeObserver(handleResize)
  if (props.dragBoundary) resizeObserver.observe(props.dragBoundary)
  window.addEventListener('resize', handleResize)
})
onUnmounted(() => {
  cancelSuction()
  finishDrag()
  resizeObserver?.disconnect()
  window.removeEventListener('resize', handleResize)
})
</script>

<template>
  <Transition name="task-panel" appear>
    <div
      v-if="showPanel"
      ref="slot"
      class="task-panel-slot"
      :class="{ 'is-absorbed': phase === 'absorbing' || phase === 'collapsed' }"
      :inert="phase !== 'expanded'"
    >
      <div class="task-panel-clip">
        <TaskPanel
          :key="taskStore.activeSessionId || ''"
          id="chat-task-panel"
          class="task-panel-inline"
          @close="closePanel"
        />
      </div>
    </div>
  </Transition>

  <Teleport v-if="overlayTarget" :to="overlayTarget">
    <div class="task-widget-overlay">
      <canvas
        ref="canvas"
        class="task-suction-canvas"
        :hidden="phase !== 'absorbing'"
        aria-hidden="true"
      />
      <Transition name="task-orb">
        <button
          v-if="showOrb"
          ref="orb"
          class="task-orb"
          :class="{
            'is-running': isRunning,
            'is-absorbing': phase === 'preparing' || phase === 'absorbing',
            'is-dragging': dragging,
          }"
          :style="{ left: `${position.x}px`, top: `${position.y}px` }"
          type="button"
          :title="`${statusLabel} · ${taskStore.stats.completed}/${taskStore.stats.total}，拖动调整位置，点击展开任务`"
          :aria-label="`${statusLabel}，共 ${taskStore.stats.total} 项任务，点击展开任务面板，可拖动调整位置`"
          :aria-expanded="showPanel"
          aria-controls="chat-task-panel"
          @click="openPanel"
          @pointerdown="startDrag"
          @pointermove="moveDrag"
          @pointerup="finishDrag"
          @pointercancel="finishDrag"
          @lostpointercapture="finishDrag"
        >
          <span class="task-orb__halo" aria-hidden="true" />
          <svg class="task-orb__orbit" viewBox="0 0 80 80" aria-hidden="true">
            <circle class="task-orb__ticks" cx="40" cy="40" r="36" />
            <circle class="task-orb__track" cx="40" cy="40" r="32" />
            <circle class="task-orb__segments" cx="40" cy="40" r="32" />
            <circle class="task-orb__node" cx="40" cy="8" r="1.5" />
            <circle class="task-orb__node" cx="40" cy="72" r="1" />
          </svg>
          <svg class="task-orb__ring" viewBox="0 0 56 56" aria-hidden="true">
            <circle class="task-orb__track" cx="28" cy="28" r="24" />
            <circle class="task-orb__progress" cx="28" cy="28" r="24" />
          </svg>
          <span class="task-orb__scan" aria-hidden="true" />
          <ClipboardList class="task-orb__core" aria-hidden="true" />
          <span class="task-orb__count" aria-hidden="true">
            {{ taskStore.stats.total > 99 ? '99+' : taskStore.stats.total }}
          </span>
        </button>
      </Transition>
    </div>
  </Teleport>
</template>

<style scoped>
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

.is-absorbed .task-panel {
  visibility: hidden;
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

.task-panel-enter-from,
.task-panel-leave-to {
  grid-template-rows: 0fr;
  opacity: 0;
  transform: translateY(10px);
}

.task-widget-overlay {
  position: absolute;
  inset: 0;
  z-index: 40;
  overflow: hidden;
  pointer-events: none;
}

.task-suction-canvas {
  position: fixed;
  inset: 0;
  width: 100vw;
  height: 100vh;
  filter: drop-shadow(0 8px 12px rgb(0 0 0 / 18%));
}

.task-orb {
  --orb-accent: var(--vscode-textLink-foreground, var(--chat-color-primary));
  --orb-secondary: var(--vscode-charts-purple, var(--orb-accent));
  position: absolute;
  display: grid;
  place-items: center;
  width: 36px;
  height: 36px;
  padding: 0;
  border: 1px solid color-mix(in srgb, var(--orb-accent) 55%, var(--chat-color-border));
  border-radius: 50%;
  background:
    radial-gradient(
      circle at 32% 20%,
      color-mix(in srgb, var(--orb-accent) 20%, transparent),
      transparent 48%
    ),
    linear-gradient(145deg, var(--chat-color-surface-container-high), var(--chat-color-background));
  color: var(--orb-accent);
  box-shadow:
    inset 0 1px 2px color-mix(in srgb, var(--orb-accent) 30%, transparent),
    inset 0 -3px 8px rgb(0 0 0 / 25%),
    0 5px 15px rgb(0 0 0 / 20%);
  transform: translate(-50%, -50%);
  isolation: isolate;
  pointer-events: auto;
  cursor: grab;
  touch-action: none;
  user-select: none;
  transition:
    box-shadow 200ms ease,
    border-color 200ms ease;
}

.task-orb > * {
  pointer-events: none;
}
.task-orb.is-dragging {
  cursor: grabbing;
}
.task-orb:focus-visible {
  outline: 2px solid var(--vscode-focusBorder, var(--orb-accent));
  outline-offset: 5px;
}

.task-orb:hover,
.task-orb.is-running,
.task-orb.is-absorbing {
  box-shadow:
    inset 0 1px 2px color-mix(in srgb, var(--orb-accent) 50%, transparent),
    inset 0 0 12px color-mix(in srgb, var(--orb-secondary) 20%, transparent),
    0 0 20px color-mix(in srgb, var(--orb-accent) 25%, transparent);
}

.task-orb::before,
.task-orb::after {
  content: '';
  position: absolute;
  inset: -6px;
  border: 1px solid var(--orb-accent);
  border-radius: 50%;
  opacity: 0;
  pointer-events: none;
}

.task-orb.is-running::before,
.task-orb.is-running::after,
.task-orb.is-absorbing::before,
.task-orb.is-absorbing::after {
  animation: inward-ring 1.6s linear infinite;
}
.task-orb.is-running::after,
.task-orb.is-absorbing::after {
  animation-delay: -0.8s;
}

.task-orb__orbit,
.task-orb__ring {
  position: absolute;
  fill: none;
  animation: orbit 6s linear infinite reverse paused;
}
.task-orb__orbit {
  inset: -6px;
  width: calc(100% + 12px);
  height: calc(100% + 12px);
  z-index: -1;
  animation: orbit 10s linear infinite paused;
}
.task-orb__ring {
  inset: 2px;
  width: calc(100% - 4px);
  height: calc(100% - 4px);
}
.task-orb__ticks {
  stroke: color-mix(in srgb, var(--orb-accent) 45%, transparent);
  stroke-width: 2;
  stroke-dasharray: 0.7 5.58;
}
.task-orb__track {
  stroke: color-mix(in srgb, var(--orb-accent) 18%, transparent);
  stroke-width: 0.8;
}
.task-orb__segments {
  stroke: var(--orb-secondary);
  stroke-width: 1.2;
  stroke-dasharray: 34 14 9 39 24 81;
}
.task-orb__node {
  fill: var(--orb-accent);
}
.task-orb__progress {
  stroke: var(--orb-accent);
  stroke-width: 1.4;
  stroke-dasharray: 46 12 10 83;
  stroke-linecap: round;
  filter: drop-shadow(0 0 2px var(--orb-accent));
}
.task-orb__halo {
  position: absolute;
  inset: -12px;
  z-index: -2;
  border-radius: 50%;
  opacity: 0.4;
  background: radial-gradient(
    circle,
    color-mix(in srgb, var(--orb-accent) 18%, transparent),
    transparent 70%
  );
}
.task-orb__scan {
  position: absolute;
  inset: 5px;
  overflow: hidden;
  border: 1px solid color-mix(in srgb, var(--orb-secondary) 20%, transparent);
  border-radius: 50%;
  background:
    repeating-linear-gradient(
      0deg,
      transparent 0 3px,
      color-mix(in srgb, var(--orb-accent) 5%, transparent) 3px 4px
    ),
    radial-gradient(
      circle at 50% 65%,
      color-mix(in srgb, var(--orb-secondary) 22%, transparent),
      transparent 75%
    );
}
.task-orb__scan::after {
  content: '';
  position: absolute;
  inset: 0;
  background: linear-gradient(
    180deg,
    transparent 25%,
    color-mix(in srgb, var(--orb-accent) 38%, transparent) 50%,
    transparent 55%
  );
  transform: translateY(-100%);
  animation: core-scan 2.6s ease-in-out infinite paused;
}
.task-orb.is-running .task-orb__orbit,
.task-orb.is-running .task-orb__ring,
.task-orb.is-running .task-orb__scan::after,
.task-orb.is-absorbing .task-orb__orbit,
.task-orb.is-absorbing .task-orb__ring,
.task-orb.is-absorbing .task-orb__scan::after {
  animation-play-state: running;
}
.task-orb__core {
  width: 16px;
  height: 16px;
  z-index: 1;
  filter: drop-shadow(0 0 3px color-mix(in srgb, var(--orb-accent) 60%, transparent));
}
.task-orb__count {
  position: absolute;
  right: -2px;
  bottom: -2px;
  min-width: 14px;
  padding: 1px 3px;
  border: 1px solid color-mix(in srgb, var(--orb-accent) 35%, var(--chat-color-border));
  border-radius: 8px;
  background: var(--chat-color-surface-container-high);
  color: var(--chat-color-text-primary);
  font-size: 8px;
  line-height: 11px;
  font-variant-numeric: tabular-nums;
}

.task-orb-enter-active,
.task-orb-leave-active {
  transition:
    opacity 160ms ease,
    transform 200ms ease;
}
.task-orb-enter-from,
.task-orb-leave-to {
  opacity: 0;
  transform: translate(-50%, -50%) scale(0.65);
}

@keyframes orbit {
  from {
    transform: rotate(-90deg);
  }
  to {
    transform: rotate(270deg);
  }
}
@keyframes inward-ring {
  0% {
    transform: scale(1.2);
    opacity: 0;
  }
  25% {
    opacity: 0.4;
  }
  100% {
    transform: scale(0.55);
    opacity: 0;
  }
}
@keyframes core-scan {
  0%,
  15% {
    transform: translateY(-100%);
  }
  75%,
  100% {
    transform: translateY(100%);
  }
}

@media (prefers-reduced-motion: reduce) {
  .task-panel-enter-active,
  .task-panel-leave-active,
  .task-orb-enter-active,
  .task-orb-leave-active {
    transition-duration: 1ms;
  }
  .task-panel-enter-from,
  .task-panel-leave-to {
    transform: none;
  }
  .task-orb,
  .task-orb *,
  .task-orb::before,
  .task-orb::after,
  .task-orb__scan::after {
    animation: none !important;
    transition: none !important;
  }
}
</style>
