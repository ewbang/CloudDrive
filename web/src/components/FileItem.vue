<script setup>
/**
 * FileItem —— 单个文件/文件夹卡片（网格与列表两态复用）。
 * 负责自身的缩略图懒加载(observeThumb)、选中态、加密锁标记，并把点击/双击/勾选/
 * 右键/长按等交互统一 emit 交回父层(FileExplorer / App)，不持有业务规则。
 */
import { computed, ref, watch, onMounted, onUnmounted, nextTick } from 'vue'
import Icon from './Icon.vue'
import FileTypeIcon from './FileTypeIcon.vue'
import { formatDateTime } from '../utils/datetime.js'
import { observeThumb, unobserveThumb } from '../utils/thumbCache.js'

const props = defineProps({
  item: { type: Object, required: true },
  selected: Boolean,
  view: { type: String, default: 'grid' },
  selectMode: Boolean
})
const emit = defineEmits(['click', 'dblclick', 'drop-folder', 'contextmenu', 'toggle', 'longpress'])

const isDropTarget = computed(() => props.item.isDir)
const wantThumb = computed(() => props.view !== 'list' && props.item.kind === 'image' && !props.item.isDir)

const iconEl = ref(null)
const thumb = ref('')
function bindThumb() {
  unobserveThumb(iconEl.value)
  thumb.value = ''
  if (wantThumb.value && iconEl.value) observeThumb(iconEl.value, props.item.path, url => { thumb.value = url || '' })
}
onMounted(bindThumb)
watch([wantThumb, () => props.item.path], async () => { await nextTick(); bindThumb() })
onUnmounted(() => unobserveThumb(iconEl.value))

/* 触摸端：长按进入多选，短按保持普通打开行为 */
let pressTimer = null
let pressStart = null
let longPressed = false
function clearPress() { if (pressTimer) clearTimeout(pressTimer); pressTimer = null; pressStart = null }
function onTouchStart(e) {
  if (e.touches.length !== 1) return
  longPressed = false
  pressStart = { x: e.touches[0].clientX, y: e.touches[0].clientY }
  pressTimer = setTimeout(() => {
    longPressed = true
    emit('longpress')
    if (navigator.vibrate) navigator.vibrate(12)
  }, 480)
}
function onTouchMove(e) {
  if (!pressStart || e.touches.length !== 1) return
  const dx = e.touches[0].clientX - pressStart.x
  const dy = e.touches[0].clientY - pressStart.y
  if (Math.abs(dx) + Math.abs(dy) > 10) clearPress()
}
function onTouchEnd() { clearPress() }
function onClick(e) {
  if (longPressed) { longPressed = false; e.preventDefault(); e.stopPropagation(); return }
  emit('click', e)
}
function onCheck(e) { e.preventDefault(); e.stopPropagation(); emit('toggle', e) }
</script>

<template>
  <div
    class="file-item"
    :class="{ selected, 'hidden-item': item.hidden, locked: item.locked }"
    :data-file-item="''"
    :data-path="item.path"
    :title="item.name"
    @click="onClick"
    @dblclick="emit('dblclick')"
    @contextmenu.prevent="emit('contextmenu', $event)"
    @touchstart.passive="onTouchStart"
    @touchmove.passive="onTouchMove"
    @touchend.passive="onTouchEnd"
    @touchcancel.passive="onTouchEnd"
    @dragover.prevent="isDropTarget && $event.dataTransfer && ($event.dataTransfer.dropEffect = 'copy')"
    @drop.prevent.stop="isDropTarget && emit('drop-folder', $event)"
  >
    <button class="file-check" :aria-label="selected ? '取消选择' : '选择'" :aria-pressed="selected" @touchstart.stop @click="onCheck" @dblclick.stop>
      <Icon name="check" :size="13" />
    </button>

    <div ref="iconEl" class="file-icon" :class="item.kind">
      <img v-if="thumb" class="file-thumb" :src="thumb" :alt="item.name" loading="lazy" />
      <FileTypeIcon v-else :kind="item.kind" :is-dir="item.isDir" :name="item.name" />
    </div>
    <div class="file-name">{{ item.name }}</div>
    <div v-if="view === 'grid'" class="file-meta">{{ item.isDir ? '文件夹' : item.sizeLabel }}</div>
    <template v-else>
      <!-- 列顺序与表头一致：名称 / 修改时间 / 大小（时间在前更符合阅读与查找习惯） -->
      <div class="file-date">{{ formatDateTime(item.mtime) }}</div>
      <div class="file-meta">{{ item.isDir ? '—' : item.sizeLabel }}</div>
    </template>
    <span v-if="item.locked" class="file-badge" style="color:var(--accent)" title="已加密">
      <Icon name="lock" :size="13" />
    </span>
    <span v-else-if="item.hidden" class="file-badge" style="color:var(--text-muted)" title="隐藏项">
      <Icon name="eyeOff" :size="13" />
    </span>
    <span v-else-if="item.unavailable" class="file-badge" style="color:var(--danger)" title="后端不可用">
      <Icon name="info" :size="13" />
    </span>
  </div>
</template>
