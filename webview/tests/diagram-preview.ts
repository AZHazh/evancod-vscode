import { createApp, h, ref } from 'vue'
import MarkdownRenderer from '../src/components/markdown/MarkdownRenderer.vue'

const content = ref('```mermaid\nflowchart TD\n A[开始] --> B[完成]')
const streaming = ref(true)
const verification = new URLSearchParams(location.search).get('verify')
if (verification) {
  content.value = `${content.value}\n\`\`\``
  streaming.value = false
  if (['temporary', 'covered'].includes(verification)) {
    const observer = new MutationObserver(() => {
      if (!document.querySelector('button[title="放大预览"]:enabled')) return
      observer.disconnect()
      const cover = document.createElement('div')
      cover.setAttribute('aria-label', '遮罩')
      cover.style.cssText = 'position:fixed;inset:0;z-index:2147483647;background:#0001'
      document.body.append(cover)
      if (verification === 'temporary') window.setTimeout(() => cover.remove(), 360)
    })
    observer.observe(document.body, { childList: true, subtree: true, attributes: true })
  }
  window.addEventListener('click', event => {
    if (verification === 'zoom' && (event.target as Element)?.closest('.diagram-modal button[title="放大"]')) event.stopPropagation()
  }, true)
  window.addEventListener('keydown', event => {
    if (verification === 'escape' && event.key === 'Escape') event.stopPropagation()
  }, true)
}
const harness = {
  posted: [] as unknown[],
  copied: '',
  update: (value: string, active = false) => { content.value = value; streaming.value = active },
}
;(window as any).diagramHarness = harness
window.acquireVsCodeApi = () => ({
  postMessage: message => harness.posted.push(message),
  getState: () => undefined,
  setState: () => undefined,
})
Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
  writeText: async (value: string) => { harness.copied = value },
} })
createApp({ render: () => h(MarkdownRenderer, { content: content.value, streaming: streaming.value }) }).mount('#app')
