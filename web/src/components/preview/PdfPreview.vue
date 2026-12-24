<script setup>
/**
 * PdfPreview —— PDF 预览器（基于 pdfjs-dist）。
 * 走 inline 通道(rawBytes)取回原始字节交给 PDF.js 解析，避开 Content-Disposition 触发
 * 的「浏览器当下载、fetch 拿不到响应体」问题；worker 用 ?url 单独打包，不阻塞主线程。
 */
import { ref, onMounted, onUnmounted, nextTick } from 'vue'
import * as pdfjsLib from 'pdfjs-dist'
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
import Icon from '../Icon.vue'
import { rawBytes } from '../../api/index.js'
import { friendlyError } from '../../composables/useToast.js'

pdfjsLib.GlobalWorkerOptions.workerSrc = workerUrl

/**
 * pdf.js 的静态资源（标准字体与 CMap）由 scripts/copy-pdfjs-assets.mjs 同步到
 * public/pdfjs/。缺了它们，未内嵌字体的 PDF 会出现文字不显示或中文乱码。
 */
const ASSET_BASE = `${import.meta.env.BASE_URL.replace(/\/$/, '')}/pdfjs/`

/** 一次性读入内存的上限。超过后改走下载，避免大文件把标签页内存撑爆。 */
const MAX_BYTES = 120 * 1024 * 1024

const props = defineProps({ item: Object })
const scroller = ref(null)
const pages = ref([])
const numPages = ref(0)
const scale = ref(1.15)
const pageNo = ref(1)
const loading = ref(true)
const loadingText = ref('正在读取 PDF…')
const error = ref('')
const tooLarge = ref(false)
/** 未渲染页的预估高度：没有它，未渲染页只占 canvas 默认的 150px，滚动与跳页会跳位。 */
const estHeight = ref(0)
let doc = null
/** 用户手动调过缩放后，就不再因容器尺寸变化自动重排。 */
let userZoomed = false
let resizeObs = null
/** 正在渲染的页号：滚动过程中同一页会被反复算进可见范围，去重避免重复绘制。 */
const inFlight = new Set()

async function load() {
  try {
    // 超过上限直接提示下载，不要把几百 MB 读进内存再判断
    if (props.item?.size > MAX_BYTES) {
      tooLarge.value = true
      error.value = `文件超过 ${Math.round(MAX_BYTES / 1024 / 1024)}MB，在线预览需要完整读入内存。请下载后查看。`
      loading.value = false
      return
    }
    // 走 inline 通道取字节：临时直链带 Content-Disposition，浏览器会判定为下载，
    // fetch 由此拿不到响应体（Chrome 直接中断并合成空响应），PDF.js 只能报错。
    const buf = await rawBytes(props.item.path)
    if (buf.byteLength > MAX_BYTES) {
      tooLarge.value = true
      error.value = `文件超过 ${Math.round(MAX_BYTES / 1024 / 1024)}MB，在线预览需要完整读入内存。请下载后查看。`
      loading.value = false
      return
    }
    loadingText.value = '正在解析 PDF…'
    doc = await pdfjsLib.getDocument({
      data: new Uint8Array(buf),
      cMapUrl: `${ASSET_BASE}cmaps/`,
      cMapPacked: true,
      standardFontDataUrl: `${ASSET_BASE}standard_fonts/`
    }).promise
    numPages.value = doc.numPages
    pages.value = Array.from({ length: doc.numPages }, (_, i) => ({ n: i + 1, rendered: false }))
    loading.value = false
    await nextTick()
    await fitToViewport()
    renderVisible()
    // 首屏兜底：容器高度可能在字体就绪后才稳定，稍后再补一次
    setTimeout(renderVisible, 60)
    // 抽屉全宽切换、窗口缩放、横竖屏旋转都会改变可用宽度，未手动缩放时重新适配
    resizeObs?.disconnect()
    if (scroller.value) {
      resizeObs = new ResizeObserver(() => {
        if (userZoomed) return
        fitToViewport().then(renderVisible)
      })
      resizeObs.observe(scroller.value)
    }
  } catch (err) {
    error.value = describe(err)
    loading.value = false
  }
}

/** PDF.js 的加密异常没有可读中文，单独识别。 */
function describe(err) {
  if (err?.name === 'PasswordException') return '此 PDF 已加密，需要密码才能打开。'
  if (err?.name === 'InvalidPDFException') return '文件不是有效的 PDF，或已损坏。'
  return friendlyError(err)
}

/**
 * 按容器可用宽度选初始缩放：窄屏（手机）能整页显示，宽屏保持 115% 舒适阅读。
 * 固定 1.15 会让手机上一张 595pt 宽的 A4 页面撑出容器，只能横向拖动。
 */
async function fitToViewport() {
  if (!doc || !scroller.value) return
  const page = await doc.getPage(1)
  const baseWidth = page.getViewport({ scale: 1 }).width
  const usable = scroller.value.clientWidth - 36 - 16   // 容器内边距 + 页面内边距
  if (!baseWidth || usable <= 0) return
  scale.value = Math.min(1.15, Math.max(0.3, +(usable / baseWidth).toFixed(2)))
  estHeight.value = Math.round(page.getViewport({ scale: scale.value }).height)
}

/**
 * 按滚动位置渲染可见页（含上下各一屏缓冲）。
 *
 * 不用 IntersectionObserver 的原因：滚动容器是抽屉内部的 flex 子项，
 * 观察器在容器尚未完成布局时注册会漏掉首屏，换页/缩放后还要反复重建。
 * 先集中读完所有位置、再统一渲染，避免「读 rect → 改 canvas」交替触发同步布局。
 */
function renderVisible() {
  const box = scroller.value
  if (!box || !pages.value.length) return
  const boxRect = box.getBoundingClientRect()
  const top = box.scrollTop
  const bottom = top + box.clientHeight
  const buffer = box.clientHeight
  const todo = []
  for (const el of box.querySelectorAll('[data-page]')) {
    // 用 rect 换算相对滚动容器的位置：offsetTop 依赖 offsetParent，
    // 而 .pdf-page-wrap 不是定位元素，直接读 offsetTop 会算到别的祖先上。
    const rect = el.getBoundingClientRect()
    const start = rect.top - boxRect.top + top
    if (start + rect.height >= top - buffer && start <= bottom + buffer) todo.push(Number(el.dataset.page))
  }
  for (const n of todo) renderPage(n)
}

/**
 * scroll 事件本身就是按帧节流的，直接渲染即可。
 * 不用 requestAnimationFrame：页面在后台或窗口不可见时 rAF 会被推迟，
 * 滚动手感不变但内容可能一直不渲染。
 */
function onScroll() { renderVisible() }

/** 直接从 DOM 取 canvas：v-for 重渲染会替换元素，缓存引用容易指向已脱离文档的旧节点。 */
function canvasFor(n) {
  return scroller.value?.querySelector(`[data-page="${n}"] canvas`) || null
}

async function renderPage(n) {
  const item = pages.value[n - 1]
  if (!item || !doc || item.rendered || item.failed || inFlight.has(n)) return
  const canvas = canvasFor(n)
  if (!canvas) return
  inFlight.add(n)
  try {
    const page = await doc.getPage(n)
    const viewport = page.getViewport({ scale: scale.value })
    const dpr = Math.min(2, window.devicePixelRatio || 1)
    canvas.width = Math.floor(viewport.width * dpr)
    canvas.height = Math.floor(viewport.height * dpr)
    canvas.style.width = `${Math.floor(viewport.width)}px`
    canvas.style.height = 'auto'
    const ctx = canvas.getContext('2d')
    await page.render({ canvasContext: ctx, viewport, transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : undefined }).promise
    item.rendered = true
  } catch (err) {
    // 单页失败不连累整份文档，但要留痕，否则用户只看到一片空白
    console.warn(`PDF 第 ${n} 页渲染失败`, err)
    item.failed = true
  } finally {
    inFlight.delete(n)
  }
}

async function changeScale(delta) {
  userZoomed = true
  scale.value = Math.min(2.5, Math.max(.3, +(scale.value + delta).toFixed(2)))
  pages.value.forEach(p => { p.rendered = false; p.failed = false })
  inFlight.clear()
  // 画布尺寸变了，先按当前滚动位置重绘，再补齐可见范围
  renderPage(pageNo.value)
  setTimeout(renderVisible, 30)
}

async function gotoPage() {
  const n = Math.min(numPages.value, Math.max(1, Number(pageNo.value) || 1))
  pageNo.value = n
  // 先渲染目标页：未渲染时该页只靠占位高度撑开，先把真实高度算出来
  await renderPage(n)
  const box = scroller.value
  const el = box?.querySelector(`[data-page="${n}"]`)
  if (!box || !el) return
  // 直接用 scrollTop 定位，不用 scrollIntoView(smooth)：平滑动画会被按需渲染
  // 引起的重排打断，最终停在目标页中部而不是顶部。
  box.scrollTop = el.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop
  renderVisible()
}

onMounted(load)
onUnmounted(() => { resizeObs?.disconnect(); doc?.destroy?.() })
</script>

<template>
  <div style="display:flex;flex-direction:column;height:100%;min-height:0">
    <div class="pdf-bar">
      <button class="btn pdf-zoom" title="缩小" :disabled="!numPages" @click="changeScale(-.2)">−</button>
      <span class="pdf-pct">{{ Math.round(scale * 100) }}%</span>
      <button class="btn pdf-zoom" title="放大" :disabled="!numPages" @click="changeScale(.2)">+</button>
      <div class="divider" />
      <input v-model="pageNo" class="input pdf-jump" type="number" min="1" :max="numPages" :disabled="!numPages" @keydown.enter="gotoPage" />
      <span class="hint">/ {{ numPages }} 页</span>
      <button class="btn" :disabled="!numPages" @click="gotoPage">跳转</button>
      <span style="flex:1" />
      <span class="hint pdf-hint">滚动按需渲染</span>
    </div>

    <div v-if="loading" class="loading-state">
      <div class="spinner" />
      <span style="margin-top:12px">{{ loadingText }}</span>
    </div>

    <div v-else-if="error" class="empty-state">
      <Icon name="pdf" :size="46" />
      <span style="color:var(--danger);max-width:460px;text-align:center">{{ error }}</span>
      <span v-if="tooLarge" class="hint">也可以先用右上角「下载文件」保存到本地再打开。</span>
    </div>

    <div v-else ref="scroller" class="pdf-page-wrap" @scroll.passive="onScroll">
      <div
        v-for="p in pages" :key="p.n" class="pdf-page" :data-page="p.n"
        :style="p.rendered || !estHeight ? null : { minHeight: estHeight + 'px' }"
      >
        <canvas />
        <div class="pdf-page-no" :class="{ 'pdf-page-err': p.failed }">
          {{ p.failed ? `第 ${p.n} 页渲染失败` : `第 ${p.n} 页` }}
        </div>
      </div>
    </div>
  </div>
</template>
