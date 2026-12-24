<script setup>
import { computed, ref, watch, defineAsyncComponent } from 'vue'
import Icon from './Icon.vue'
import FileTypeIcon from './FileTypeIcon.vue'
import { downloadSingle } from '../api/index.js'
import { toast, friendlyError } from '../composables/useToast.js'
import { formatBytes } from '../utils/fileEntries.js'

const TextPreview = defineAsyncComponent(() => import('./preview/TextPreview.vue'))
const MarkdownPreview = defineAsyncComponent(() => import('./preview/MarkdownPreview.vue'))
const PdfPreview = defineAsyncComponent(() => import('./preview/PdfPreview.vue'))
const ImagePreview = defineAsyncComponent(() => import('./preview/ImagePreview.vue'))
const AudioPreview = defineAsyncComponent(() => import('./preview/AudioPreview.vue'))
const VideoPreview = defineAsyncComponent(() => import('./preview/VideoPreview.vue'))
const OfficePreview = defineAsyncComponent(() => import('./preview/OfficePreview.vue'))

const props = defineProps({
  open: Boolean,
  item: Object,
  items: { type: Array, default: () => [] },
  index: { type: Number, default: 0 }
})
const emit = defineEmits(['close', 'navigate'])

const full = ref(false)
const KIND_LABEL = {
  text: '文本 / 代码', markdown: 'Markdown', pdf: 'PDF 文档', image: '图片',
  audio: '音频', video: '视频', 'video-flv': 'FLV 视频', 'video-hls': 'HLS 视频',
  office: 'Office 文档', other: '不支持预览'
}
const isOffice = computed(() => props.item?.kind === 'office')
const component = computed(() => {
  const k = props.item?.kind || 'other'
  if (k === 'text') return TextPreview
  if (k === 'markdown') return MarkdownPreview
  if (k === 'pdf') return PdfPreview
  if (k === 'image') return ImagePreview
  if (k === 'audio') return AudioPreview
  if (k.startsWith('video')) return VideoPreview
  if (k === 'office') return OfficePreview
  return null
})
const canNavigate = computed(() => props.items.length > 1)

function onKey(e) {
  if (!props.open) return
  // ONLYOFFICE 编辑器自己要接管方向键、Esc 与各种组合键，抽屉不要抢快捷键
  if (isOffice.value) return
  if (e.key === 'Escape') emit('close')
  else if (e.key === 'ArrowLeft' && canNavigate.value) emit('navigate', -1)
  else if (e.key === 'ArrowRight' && canNavigate.value) emit('navigate', 1)
}
watch(() => props.open, open => {
  if (open) document.addEventListener('keydown', onKey)
  else document.removeEventListener('keydown', onKey)
})
</script>

<template>
  <Teleport to="body">
    <template v-if="open && item">
      <div class="drawer-backdrop" @click="emit('close')" />
      <div class="drawer" :class="{ full, office: isOffice }">
        <div class="drawer-header">
          <FileTypeIcon :kind="item.kind" :is-dir="item.isDir" :name="item.name" :size="24" />
          <div class="drawer-title" :title="item.name">{{ item.name }}</div>
          <span class="chip">{{ KIND_LABEL[item.kind] || '文件' }}</span>
          <button class="icon-btn" :disabled="!canNavigate" title="上一个" @click="emit('navigate', -1)"><Icon name="chevronLeft" :size="18" /></button>
          <span v-if="canNavigate" class="hint">{{ index + 1 }}/{{ items.length }}</span>
          <button class="icon-btn" :disabled="!canNavigate" title="下一个" @click="emit('navigate', 1)"><Icon name="chevronRight" :size="18" /></button>
          <div class="divider" />
          <button class="icon-btn" :title="full ? '退出全宽' : '全宽预览'" @click="full = !full"><Icon name="fullscreen" :size="18" /></button>
          <button class="icon-btn" title="下载文件" @click="downloadSingle(item.path).catch(e => toast.error(friendlyError(e)))"><Icon name="download" :size="18" /></button>
          <button class="icon-btn" title="关闭 (Esc)" @click="emit('close')"><Icon name="close" :size="18" /></button>
        </div>

        <div class="drawer-body">
          <Suspense>
            <component :is="component" v-if="component" :key="item.path" :item="item" />
            <div v-else class="preview-center" style="gap:14px">
              <Icon name="archive" :size="54" />
              <strong>此文件类型不支持在线预览</strong>
              <span class="hint">支持文本、Markdown、PDF、图片、音频、视频与 Office 文档</span>
              <button class="btn btn-primary" @click="downloadSingle(item.path).catch(e => toast.error(friendlyError(e)))">
                <Icon name="download" :size="16" />下载文件
              </button>
            </div>
            <template #fallback><div class="loading-state"><div class="spinner" /><span style="margin-top:12px">正在加载预览器…</span></div></template>
          </Suspense>
        </div>

        <div class="drawer-footer">
          <span class="hint" style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">{{ item.path }}</span>
          <span class="hint">{{ formatBytes(item.size) }}</span>
          <span class="hint">{{ isOffice ? 'Office 在线预览 · 点右上角关闭' : '← → 切换 · Esc 关闭' }}</span>
        </div>
      </div>
    </template>
  </Teleport>
</template>
