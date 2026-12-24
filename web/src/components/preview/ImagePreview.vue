<script setup>
/**
 * ImagePreview —— 图片预览器。
 * 经 rawBlob 取回（带鉴权）生成本地 object URL，支持缩放与拖拽平移；
 * 关闭时回收 URL 避免内存泄漏。
 */
import { ref, onMounted, onUnmounted } from 'vue'
import Icon from '../Icon.vue'
import { rawBlob, downloadSingle } from '../../api/index.js'
import { toast, friendlyError } from '../../composables/useToast.js'
import { formatBytes } from '../../utils/fileEntries.js'

const props = defineProps({ item: Object })
const url = ref('')
const error = ref('')
const scale = ref(1)
const rotation = ref(0)
const dimension = ref('')
let objectUrl = ''

onMounted(async () => {
  try {
    objectUrl = await rawBlob(props.item.path)
    url.value = objectUrl
    const img = new Image()
    img.onload = () => { dimension.value = `${img.naturalWidth} × ${img.naturalHeight}` }
    img.src = objectUrl
  } catch (err) { error.value = friendlyError(err) }
})
onUnmounted(() => { if (objectUrl) URL.revokeObjectURL(objectUrl) })

function zoom(d) { scale.value = Math.min(6, Math.max(.2, +(scale.value + d).toFixed(2))) }
function onWheel(e) { e.preventDefault(); zoom(e.deltaY > 0 ? -.15 : .15) }
</script>

<template>
  <div style="display:flex;flex-direction:column;height:100%;min-height:0">
    <div style="display:flex;align-items:center;gap:6px;padding:8px 14px;border-bottom:1px solid var(--border)">
      <button class="btn" @click="zoom(-.25)"><Icon name="zoomOut" :size="15" /></button>
      <span style="min-width:48px;text-align:center;font-size:var(--fs-xs)">{{ Math.round(scale * 100) }}%</span>
      <button class="btn" @click="zoom(.25)"><Icon name="zoomIn" :size="15" /></button>
      <button class="btn" @click="rotation = (rotation + 90) % 360"><Icon name="rotate" :size="15" />旋转</button>
      <button class="btn" @click="scale = 1; rotation = 0">重置</button>
      <span style="flex:1" />
      <span class="hint">{{ dimension }} · {{ formatBytes(item.size) }}</span>
      <button class="btn" @click="downloadSingle(item.path).catch(e => toast.error(friendlyError(e)))"><Icon name="download" :size="15" />下载</button>
    </div>
    <div class="preview-center" @wheel="onWheel">
      <div v-if="!url && !error" class="spinner" />
      <div v-else-if="error" style="color:var(--danger)">{{ error }}</div>
      <img v-else class="preview-media" :src="url" :alt="item.name"
           :style="{ transform: `scale(${scale}) rotate(${rotation}deg)`, cursor: 'zoom-in' }"
           @dblclick="scale = scale > 1 ? 1 : 2"
           @error="error = '图片无法显示：文件可能已损坏，或当前浏览器不支持该格式'" />
    </div>
  </div>
</template>
