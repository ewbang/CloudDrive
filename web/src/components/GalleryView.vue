<script setup>
import { ref, reactive, onMounted, onUnmounted, computed, watch, nextTick } from 'vue'
import Icon from './Icon.vue'
import { rawBlob } from '../api/index.js'

const props = defineProps({
  items: { type: Array, default: () => [] },
  config: { type: Object, default: () => ({}) },
  selectedPaths: { type: Array, default: () => [] },
  selectMode: Boolean
})
const emit = defineEmits(['item-click', 'item-toggle', 'item-longpress', 'item-contextmenu', 'open', 'container'])

const root = ref(null)
const urls = reactive({})
const pending = new Set()
const queue = []
let active = 0
let io = null

async function pump() {
  while (active < 3 && queue.length) {
    const path = queue.shift()
    active++
    try { urls[path] = await rawBlob(path, { thumb: true }) }
    catch { urls[path] = '' }
    finally { active--; pump() }
  }
}
function load(path) {
  if (!path || urls[path] || pending.has(path)) return
  pending.add(path)
  queue.push(path)
  pump()
}
/** DOM 挂载 / 列表变化后统一注册懒加载观察，避免 ref 回调早于观察器创建。 */
async function observeAll() {
  if (!io || !root.value) return
  await nextTick()
  for (const el of root.value.querySelectorAll('.gallery-item[data-path]')) {
    const path = el.dataset.path
    if (!path || urls[path] || pending.has(path)) continue
    io.observe(el)
  }
}
const gridStyle = computed(() => ({
  '--gallery-gap': `${props.config.gap ?? 14}px`,
  '--gallery-size': `${props.config.thumbnailSize ?? 200}px`,
  '--gallery-radius': `${props.config.radius ?? 14}px`,
  '--gallery-fit': props.config.fit || 'cover',
  gridTemplateColumns: props.config.columns && props.config.columns !== 'auto'
    ? `repeat(${props.config.columns}, minmax(0, 1fr))` : undefined
}))
const selectedSet = computed(() => new Set(props.selectedPaths))

onMounted(() => {
  emit('container', root.value)
  io = new IntersectionObserver(entries => {
    for (const e of entries) {
      if (!e.isIntersecting) continue
      load(e.target.dataset.path)
      io.unobserve(e.target)
    }
  }, { root: root.value, rootMargin: '200px' })
  observeAll()
})
watch(() => props.items, observeAll)
onUnmounted(() => {
  io?.disconnect()
  for (const u of Object.values(urls)) if (u) URL.revokeObjectURL(u)
})

/* 触摸端长按进入多选 */
let pressTimer = null
let pressStart = null
let longPressed = false
function clearPress() { if (pressTimer) clearTimeout(pressTimer); pressTimer = null; pressStart = null }
function onTouchStart(e, item) {
  if (e.touches.length !== 1) return
  longPressed = false
  pressStart = { x: e.touches[0].clientX, y: e.touches[0].clientY }
  pressTimer = setTimeout(() => {
    longPressed = true
    emit('item-longpress', item)
    if (navigator.vibrate) navigator.vibrate(12)
  }, 480)
}
function onTouchMove(e) {
  if (!pressStart || e.touches.length !== 1) return
  const dx = e.touches[0].clientX - pressStart.x
  const dy = e.touches[0].clientY - pressStart.y
  if (Math.abs(dx) + Math.abs(dy) > 10) clearPress()
}
function onClick(e, item, i) {
  if (longPressed) { longPressed = false; e.preventDefault(); e.stopPropagation(); return }
  emit('item-click', e, item, i)
}
function onCheck(e, item) { e.preventDefault(); e.stopPropagation(); emit('item-toggle', item, e) }
</script>

<template>
  <div ref="root" class="gallery-grid" :style="gridStyle">
    <div v-for="(item, i) in items" :key="item.path"
         class="gallery-item"
         :class="{ selected: selectedSet.has(item.path) }"
         :data-file-item="''" :data-path="item.path"
         :title="item.name"
         @click="onClick($event, item, i)"
         @dblclick="emit('open', i)"
         @contextmenu.prevent="emit('item-contextmenu', $event, item)"
         @touchstart.passive="onTouchStart($event, item)"
         @touchmove.passive="onTouchMove"
         @touchend.passive="clearPress"
         @touchcancel.passive="clearPress">
      <img v-if="urls[item.path]" :src="urls[item.path]" :alt="item.name" loading="lazy" />
      <div v-else class="gallery-placeholder"><Icon name="image" :size="30" /></div>
      <button class="gallery-check" :aria-label="selectedSet.has(item.path) ? '取消选择' : '选择'" @touchstart.stop @click="onCheck($event, item)" @dblclick.stop>
        <Icon name="check" :size="14" />
      </button>
      <div v-if="config.showFilename" class="gallery-caption">{{ item.name }}</div>
    </div>
    <div v-if="!items.length" class="empty-state" style="grid-column:1 / -1">
      <div class="empty-art"><Icon name="image" :size="42" /></div>
      <strong>此目录暂无图片</strong>
      <span>上传 JPG、PNG、GIF 或 WebP 文件后，将在此生成缩略图画廊。</span>
    </div>
  </div>
</template>
