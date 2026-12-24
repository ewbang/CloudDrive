<script setup>
/**
 * Lightbox —— 画廊大图查看器（Teleport 到 body 的全屏层）。
 * 与 GalleryView 配合：左右切换、ESC / 方向键导航；图片经 rawBlob 取回（带鉴权），
 * 关闭时回收 object URL 避免内存泄漏。
 */
import { ref, watch, computed, onMounted, onUnmounted } from 'vue'
import Icon from './Icon.vue'
import { rawBlob, downloadSingle } from '../api/index.js'
import { toast, friendlyError } from '../composables/useToast.js'
import { formatBytes } from '../utils/fileEntries.js'

const props = defineProps({ open: Boolean, items: Array, index: Number })
const emit = defineEmits(['close', 'update:index'])

const root = ref(null)
const url = ref('')
const error = ref('')
const scale = ref(1)
const rotation = ref(0)
const dimensions = ref('')
const current = computed(() => props.items?.[props.index] || null)
let objectUrl = ''

function release() { if (objectUrl) { URL.revokeObjectURL(objectUrl); objectUrl = '' } }

async function load() {
  release()
  url.value = ''
  error.value = ''
  dimensions.value = ''
  scale.value = 1
  rotation.value = 0
  const item = current.value
  if (!item || !props.open) return
  try {
    const u = await rawBlob(item.path)
    objectUrl = u
    url.value = u
    const img = new Image()
    img.onload = () => { dimensions.value = `${img.naturalWidth} × ${img.naturalHeight}` }
    img.src = u
  } catch (err) { toast.error(friendlyError(err)) }
}
watch(() => [props.open, props.index, current.value?.path], load, { immediate: true })

function go(delta) {
  if (!props.items?.length) return
  const next = (props.index + delta + props.items.length) % props.items.length
  emit('update:index', next)
}
function zoom(delta) { scale.value = Math.min(6, Math.max(.2, +(scale.value + delta).toFixed(2))) }
function onWheel(e) { e.preventDefault(); zoom(e.deltaY > 0 ? -.15 : .15) }
async function fullscreen() {
  try {
    if (document.fullscreenElement) await document.exitFullscreen()
    else await root.value?.requestFullscreen()
  } catch { toast.warn('当前浏览器不支持全屏') }
}
function onKey(e) {
  if (!props.open) return
  if (e.key === 'Escape') emit('close')
  else if (e.key === 'ArrowRight') go(1)
  else if (e.key === 'ArrowLeft') go(-1)
  else if (e.key === '+' || e.key === '=') zoom(.25)
  else if (e.key === '-') zoom(-.25)
}
onMounted(() => document.addEventListener('keydown', onKey))
onUnmounted(() => { document.removeEventListener('keydown', onKey); release() })
</script>

<template>
  <Teleport to="body">
    <div v-if="open" ref="root" class="lightbox" @wheel="onWheel">
      <div class="lightbox-toolbar">
        <Icon name="image" :size="18" />
        <strong style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">{{ current?.name }}</strong>
        <button class="btn" title="缩小" @click="zoom(-.25)"><Icon name="zoomOut" :size="16" /></button>
        <span style="min-width:46px;text-align:center">{{ Math.round(scale * 100) }}%</span>
        <button class="btn" title="放大" @click="zoom(.25)"><Icon name="zoomIn" :size="16" /></button>
        <button class="btn" title="旋转 90°" @click="rotation = (rotation + 90) % 360"><Icon name="rotate" :size="16" /></button>
        <button class="btn" title="重置" @click="scale = 1; rotation = 0"><Icon name="refresh" :size="16" /></button>
        <button class="btn" title="全屏" @click="fullscreen"><Icon name="fullscreen" :size="16" /></button>
        <button class="btn" title="下载" @click="downloadSingle(current.path).catch(e => toast.error(friendlyError(e)))"><Icon name="download" :size="16" /></button>
        <button class="btn" title="关闭" @click="emit('close')"><Icon name="close" :size="16" /></button>
      </div>
      <div class="lightbox-stage">
        <button class="lightbox-nav prev" @click="go(-1)"><Icon name="chevronLeft" :size="22" /></button>
        <img v-if="url && !error" :src="url" :alt="current?.name"
             :style="{ transform: `scale(${scale}) rotate(${rotation}deg)`, cursor: scale > 1 ? 'grab' : 'zoom-in' }"
             @dblclick="scale = scale > 1 ? 1 : 2"
             @error="error = '图片无法显示：文件可能已损坏，或当前浏览器不支持该格式'" />
        <div v-else-if="error" style="color:#fff;text-align:center;padding:24px;line-height:1.8">
          <Icon name="image" :size="42" />
          <div style="margin-top:12px">{{ error }}</div>
        </div>
        <div v-else class="spinner" style="border-top-color:#fff" />
        <button class="lightbox-nav next" @click="go(1)"><Icon name="chevronRight" :size="22" /></button>
      </div>
      <div class="lightbox-footer">
        {{ props.index + 1 }} / {{ items?.length || 0 }} · {{ dimensions || '读取中' }} · {{ formatBytes(current?.size) }} · 滚轮缩放，双击放大，← → 切换，Esc 退出
      </div>
    </div>
  </Teleport>
</template>
