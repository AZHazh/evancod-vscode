interface Point {
  x: number
  y: number
}

interface Surface {
  texture: HTMLCanvasElement
  bounds: DOMRect
  left: number
  top: number
  width: number
  height: number
  rows: number
  vertices: Point[]
}

const COLUMNS = 24
const PADDING = 2
const TASK_DURATION = 150
const TASK_INTERVAL = TASK_DURATION * 0.7
const clamp = (value: number) => Math.max(0, Math.min(1, value))
const smoothStep = (value: number) => value * value * (3 - 2 * value)

// 将计算后的样式内联，快照不依赖外部样式表、主题变量或 scoped 选择器。
// 只复制绘制需要的属性，避免把大量继承的自定义变量写入每个节点。
const snapshotProperties = [
  'display',
  'position',
  'box-sizing',
  'width',
  'height',
  'min-width',
  'min-height',
  'max-width',
  'max-height',
  'padding',
  'margin',
  'gap',
  'flex',
  'flex-direction',
  'flex-wrap',
  'align-items',
  'justify-content',
  'place-items',
  'grid-template-columns',
  'color',
  'background-color',
  'background-image',
  'border',
  'border-radius',
  'font-family',
  'font-size',
  'font-weight',
  'font-style',
  'font-variant-numeric',
  'line-height',
  'letter-spacing',
  'text-align',
  'text-decoration',
  'text-overflow',
  'white-space',
  'word-break',
  'overflow',
  'opacity',
  'fill',
  'stroke',
  'stroke-width',
  'stroke-linecap',
  'stroke-linejoin',
  'stroke-dasharray',
  'transform',
  'transform-origin',
]

async function prepareSurface(
  element: HTMLElement,
  emptyPanel = false,
  clip?: DOMRect
): Promise<Surface> {
  const original = element.getBoundingClientRect()
  const bounds = clip
    ? new DOMRect(
        Math.max(original.left, clip.left),
        Math.max(original.top, clip.top),
        Math.min(original.right, clip.right) - Math.max(original.left, clip.left),
        Math.min(original.bottom, clip.bottom) - Math.max(original.top, clip.top)
      )
    : original
  const clone = element.cloneNode(true) as HTMLElement
  const sourceNodes = [element, ...element.querySelectorAll<HTMLElement | SVGElement>('*')]
  const cloneNodes = [clone, ...clone.querySelectorAll<HTMLElement | SVGElement>('*')]
  sourceNodes.forEach((source, index) => {
    const target = cloneNodes[index]
    const computed = getComputedStyle(source)
    for (const property of snapshotProperties) {
      target.style.setProperty(property, computed.getPropertyValue(property))
    }
    target.removeAttribute('id')
    target.style.animation = 'none'
    target.style.transition = 'none'
    // 快照里的 foreignObject 不继承页面滚动条样式；隐藏原生滚动条，
    // 避免它重新占用布局空间，挤出横向滚动条并改变任务行的位置。
    if (
      [computed.overflowX, computed.overflowY].some(value => value === 'auto' || value === 'scroll')
    ) {
      target.style.overflow = 'hidden'
    }
    if (emptyPanel && target.classList.contains('task-row')) target.style.visibility = 'hidden'
  })
  Object.assign(clone.style, {
    width: `${original.width}px`,
    height: `${original.height}px`,
    margin: '0',
    position: 'relative',
    left: `${original.left - bounds.left}px`,
    top: `${original.top - bounds.top}px`,
    transform: 'none',
    boxShadow: 'none',
  })
  // 保留滚动列表当前可见的条目位置，空白底板和条目快照保持对齐。
  const originalContent = element.querySelector<HTMLElement>('.panel-content')
  const clonedRows = clone.querySelector<HTMLElement>('.task-rows')
  if (originalContent && clonedRows) {
    clonedRows.style.transform = `translateY(${-originalContent.scrollTop}px)`
  }
  const width = bounds.width + PADDING * 2
  const height = bounds.height + PADDING * 2
  const snapshot = document.createElementNS('http://www.w3.org/1999/xhtml', 'div')
  snapshot.style.cssText = `box-sizing:border-box;width:${width}px;height:${height}px;padding:${PADDING}px;overflow:hidden;`
  snapshot.append(clone)
  const markup = new XMLSerializer().serializeToString(snapshot)
  const pixelRatio = Math.min(window.devicePixelRatio || 1, 2)
  const image = new Image()
  image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width * pixelRatio}" height="${height * pixelRatio}" viewBox="0 0 ${width} ${height}"><foreignObject width="100%" height="100%">${markup}</foreignObject></svg>`
  )}`
  await image.decode()
  const texture = document.createElement('canvas')
  texture.width = Math.ceil(width * pixelRatio)
  texture.height = Math.ceil(height * pixelRatio)
  const context = texture.getContext('2d')
  if (!context) throw new Error('无法创建任务动画快照')
  context.drawImage(image, 0, 0, texture.width, texture.height)
  const rows = emptyPanel ? 20 : 4
  const vertices: Point[] = []
  for (let row = 0; row <= rows; row++) {
    for (let column = 0; column <= COLUMNS; column++) {
      vertices.push({ x: (column / COLUMNS) * width, y: (row / rows) * height })
    }
  }
  return {
    texture,
    bounds,
    width,
    height,
    rows,
    vertices,
    left: bounds.left - PADDING,
    top: bounds.top - PADDING,
  }
}

// 与参考动画相同：靠近吸入口的网格先受力，逐渐收窄成弯曲漏斗。
function createDeformation(bounds: DOMRect, progress: number, sink: Point) {
  if (progress === 0) return null
  const axis = Math.atan2(
    bounds.top + bounds.height / 2 - sink.y,
    bounds.left + bounds.width / 2 - sink.x
  )
  const radius = Math.max(
    1,
    Math.hypot(bounds.left - sink.x, bounds.top - sink.y),
    Math.hypot(bounds.right - sink.x, bounds.top - sink.y),
    Math.hypot(bounds.left - sink.x, bounds.bottom - sink.y),
    Math.hypot(bounds.right - sink.x, bounds.bottom - sink.y)
  )
  const inset = Math.min(
    sink.x - bounds.left,
    bounds.right - sink.x,
    sink.y - bounds.top,
    bounds.bottom - sink.y
  )
  const funnel = 1 - clamp(inset / Math.max(1, Math.min(bounds.width, bounds.height) / 2))
  return (point: Point): Point => {
    const dx = point.x - sink.x
    const dy = point.y - sink.y
    const originalDistance = Math.hypot(dx, dy)
    const originalAngle = Math.atan2(dy, dx) - axis
    const relativeAngle = Math.atan2(Math.sin(originalAngle), Math.cos(originalAngle))
    const delay = Math.pow(clamp(originalDistance / radius), 0.8) * 0.32
    const local = clamp((progress - delay) / (1 - delay))
    const tension = smoothStep(local)
    const distance = originalDistance * (1 - Math.pow(local, 2.2))
    const neck = 1 - Math.pow(tension, 0.75) * 0.94 * funnel
    const curl = Math.sin(tension * Math.PI) * 0.12 * funnel
    const angle = axis + relativeAngle * neck + curl
    return { x: sink.x + Math.cos(angle) * distance, y: sink.y + Math.sin(angle) * distance }
  }
}

function drawTriangle(
  context: CanvasRenderingContext2D,
  surface: Surface,
  a: number,
  b: number,
  c: number,
  points: Point[]
) {
  const sourceA = surface.vertices[a]
  const sourceB = surface.vertices[b]
  const sourceC = surface.vertices[c]
  const targetA = points[a]
  const targetB = points[b]
  const targetC = points[c]
  const sx1 = sourceB.x - sourceA.x
  const sy1 = sourceB.y - sourceA.y
  const sx2 = sourceC.x - sourceA.x
  const sy2 = sourceC.y - sourceA.y
  const determinant = sx1 * sy2 - sy1 * sx2
  const dx1 = targetB.x - targetA.x
  const dy1 = targetB.y - targetA.y
  const dx2 = targetC.x - targetA.x
  const dy2 = targetC.y - targetA.y
  const m11 = (dx1 * sy2 - dx2 * sy1) / determinant
  const m12 = (dy1 * sy2 - dy2 * sy1) / determinant
  const m21 = (dx2 * sx1 - dx1 * sx2) / determinant
  const m22 = (dy2 * sx1 - dy1 * sx2) / determinant
  context.save()
  context.beginPath()
  const centerX = (targetA.x + targetB.x + targetC.x) / 3
  const centerY = (targetA.y + targetB.y + targetC.y) / 3
  ;[targetA, targetB, targetC].forEach((point, index) => {
    const dx = point.x - centerX
    const dy = point.y - centerY
    const overlap = 0.6 / Math.max(Math.hypot(dx, dy), 0.01)
    const x = point.x + dx * overlap
    const y = point.y + dy * overlap
    if (index === 0) context.moveTo(x, y)
    else context.lineTo(x, y)
  })
  context.closePath()
  context.clip()
  context.transform(
    m11,
    m12,
    m21,
    m22,
    targetA.x - m11 * sourceA.x - m21 * sourceA.y,
    targetA.y - m12 * sourceA.x - m22 * sourceA.y
  )
  context.drawImage(surface.texture, 0, 0, surface.width, surface.height)
  context.restore()
}

function renderSurface(
  context: CanvasRenderingContext2D,
  surface: Surface,
  deform: ((point: Point) => Point) | null
) {
  if (!deform) {
    context.drawImage(surface.texture, surface.left, surface.top, surface.width, surface.height)
    return
  }
  const points = surface.vertices.map(vertex =>
    deform({
      x: surface.left + vertex.x,
      y: surface.top + vertex.y,
    })
  )
  for (let row = 0; row < surface.rows; row++) {
    for (let column = 0; column < COLUMNS; column++) {
      const a = row * (COLUMNS + 1) + column
      const b = a + 1
      const c = a + COLUMNS + 1
      drawTriangle(context, surface, a, b, c, points)
      drawTriangle(context, surface, b, c + 1, c, points)
    }
  }
}

export async function playTaskSuction(options: {
  panel: HTMLElement
  canvas: HTMLCanvasElement
  getSink: () => Point
  onReady: () => void
  signal: AbortSignal
}) {
  const { panel, canvas, getSink, onReady, signal } = options
  const context = canvas.getContext('2d')
  if (!context || signal.aborted) return
  const clip = panel.querySelector('.panel-content')?.getBoundingClientRect()
  const sink = getSink()
  const items = [...panel.querySelectorAll<HTMLElement>('.task-row')]
    .filter(item => {
      const bounds = item.getBoundingClientRect()
      return bounds.height > 0 && (!clip || (bounds.bottom > clip.top && bounds.top < clip.bottom))
    })
    .sort((a, b) => {
      const distance = (item: HTMLElement) => {
        const bounds = item.getBoundingClientRect()
        return Math.hypot(
          bounds.left + bounds.width / 2 - sink.x,
          bounds.top + bounds.height / 2 - sink.y
        )
      }
      return distance(a) - distance(b)
    })
  const surfaces = await Promise.all([
    ...items.map(item => prepareSurface(item, false, clip)),
    prepareSurface(panel, true),
  ])
  if (signal.aborted) return
  const pixelRatio = Math.min(window.devicePixelRatio || 1, 2)
  canvas.width = Math.ceil(innerWidth * pixelRatio)
  canvas.height = Math.ceil(innerHeight * pixelRatio)
  const panelSurface = surfaces[surfaces.length - 1]
  const tasksDuration = items.length ? (items.length - 1) * TASK_INTERVAL + TASK_DURATION : 0
  const duration = tasksDuration + 200
  const panelStart = Math.min(TASK_DURATION * 0.35, tasksDuration * 0.2)
  await new Promise<void>(resolve => {
    let frameId = 0
    let startedAt: number | undefined
    const finish = () => {
      cancelAnimationFrame(frameId)
      signal.removeEventListener('abort', finish)
      context.clearRect(0, 0, canvas.width, canvas.height)
      resolve()
    }
    signal.addEventListener('abort', finish, { once: true })
    const animate = (timestamp: number) => {
      startedAt ??= timestamp
      const elapsed = timestamp - startedAt
      if (elapsed >= duration) return finish()
      context.setTransform(pixelRatio, 0, 0, pixelRatio, 0, 0)
      context.clearRect(0, 0, innerWidth, innerHeight)
      const sink = getSink()
      const panelProgress = Math.pow(clamp((elapsed - panelStart) / (duration - panelStart)), 1.65)
      const deformPanel = createDeformation(panelSurface.bounds, panelProgress, sink)
      renderSurface(context, panelSurface, deformPanel)
      for (let index = items.length - 1; index >= 0; index--) {
        const progress = clamp((elapsed - index * TASK_INTERVAL) / TASK_DURATION)
        if (progress >= 1) continue
        const surface = surfaces[index]
        const deformTask = createDeformation(surface.bounds, smoothStep(progress), sink)
        renderSurface(
          context,
          surface,
          deformPanel || deformTask
            ? point => {
                const attached = deformPanel ? deformPanel(point) : point
                return deformTask ? deformTask(attached) : attached
              }
            : null
        )
      }
      // 首帧已画好再隐藏真实面板，准备快照期间保持原面板可见。
      if (elapsed === 0) onReady()
      frameId = requestAnimationFrame(animate)
    }
    frameId = requestAnimationFrame(animate)
  })
}
