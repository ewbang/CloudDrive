<script setup>
/**
 * 文件类型图标 · Windows 资源管理器风格。
 * 黄色双层文件夹、白色折角纸张、压缩包带拉链，本地与云存储共用同一套图形。
 */
import { computed } from 'vue'

const props = defineProps({
  kind: { type: String, default: 'other' },
  isDir: { type: Boolean, default: false },
  name: { type: String, default: '' },
  /** 0 表示撑满父容器（列表/网格卡片），数字则作为固定方形边长 */
  size: { type: Number, default: 0 }
})

/* Windows 的文件夹与纸张配色（Fluent / Explorer 观感） */
const FOLDER_BACK = '#E9A93B'
const FOLDER_EDGE = '#D99A2B'
const PAGE_STROKE = '#C4CFDE'
const PAGE_FOLD = '#EDF1F7'

/* 各类文件的标注色 */
const INK = {
  pdf: '#E0393E',
  office: '#2B579A',
  markdown: '#3B6FE0',
  text: '#5A6B85',
  other: '#7A879B',
  image: '#2C8BF2',
  video: '#7C5CFF',
  audio: '#0E9F8E',
  cloud: '#1E86E5'
}

const ARCHIVE_EXT = ['zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz']

const EXT_KIND = {
  image: ['jpg', 'jpeg', 'png', 'gif', 'webp', 'svg', 'bmp', 'avif', 'ico', 'tif', 'tiff'],
  video: ['mp4', 'm4v', 'webm', 'ogv', 'mov', 'flv', 'm3u8', 'mkv'],
  audio: ['mp3', 'flac', 'ogg', 'wav', 'aac', 'm4a', 'opus', 'wma'],
  markdown: ['md', 'markdown'],
  pdf: ['pdf']
}

const ext = computed(() => {
  const base = String(props.name || '').split('/').pop()
  const i = base.lastIndexOf('.')
  return i > 0 ? base.slice(i + 1).toLowerCase() : ''
})

function inferKind() {
  if (!ext.value) return 'text'
  for (const [k, list] of Object.entries(EXT_KIND)) if (list.includes(ext.value)) return k
  return 'other'
}

const key = computed(() => {
  const raw = props.kind || inferKind()
  if (raw === 'cloud') return 'cloud'
  if (props.isDir || raw === 'folder') return ARCHIVE_EXT.includes(ext.value) ? 'archive' : 'folder'
  if (String(raw).startsWith('video')) return 'video'
  if (raw === 'other' && ARCHIVE_EXT.includes(ext.value)) return 'archive'
  return INK[raw] ? raw : 'other'
})

const isFolderLike = computed(() => ['folder', 'archive'].includes(key.value))

const ink = computed(() => INK[key.value] || INK.other)

/* 文档用扩展名标注，比通用线性图形更容易一眼认出 */
const label = computed(() => {
  if (key.value === 'pdf') return 'PDF'
  if (key.value === 'markdown') return 'MD'
  const e = ext.value.toUpperCase()
  if (e && e.length <= 4) return e
  return e ? e.slice(0, 4) : 'FILE'
})
const labelSize = computed(() => {
  const n = label.value.length
  return n >= 4 ? 5.6 : n === 3 ? 6.6 : n === 2 ? 7.6 : 8.4
})

const rootStyle = computed(() => (props.size ? { width: `${props.size}px`, height: `${props.size}px` } : {}))
</script>

<template>
  <span class="ft-icon" :class="`ft-${key}`" :style="rootStyle" aria-hidden="true">
    <svg class="ft-svg" viewBox="0 0 32 32" fill="none">
      <defs>
        <linearGradient id="ft-folder-front" x1="6" y1="12" x2="26" y2="27" gradientUnits="userSpaceOnUse">
          <stop offset="0" stop-color="#FFDA70" />
          <stop offset="1" stop-color="#F5B427" />
        </linearGradient>
        <linearGradient id="ft-cloud-fill" x1="8" y1="9" x2="24" y2="24" gradientUnits="userSpaceOnUse">
          <stop offset="0" stop-color="#62B4F5" />
          <stop offset="1" stop-color="#1E7FD4" />
        </linearGradient>
      </defs>

      <g transform="translate(16 16) scale(1.12) translate(-16 -16)">
      <!-- 文件夹 / 压缩包：Windows 黄色双层文件夹 -->
      <template v-if="isFolderLike">
        <path d="M3.4 9.5a2.6 2.6 0 0 1 2.6-2.6h5.4c.7 0 1.37.28 1.86.77l1.9 1.9h9.24a2.6 2.6 0 0 1 2.6 2.6v1.3H3.4z"
              :fill="FOLDER_BACK" />
        <path d="M3.4 12.7h25.2v10.6a2.6 2.6 0 0 1-2.6 2.6H6a2.6 2.6 0 0 1-2.6-2.6z"
              fill="url(#ft-folder-front)" :stroke="FOLDER_EDGE" stroke-width=".7" />
        <path d="M3.9 13.2h24.2" stroke="#FFFFFF" stroke-opacity=".6" stroke-width="1.1" stroke-linecap="round" />
        <!-- 压缩包：中间一条拉链 -->
        <g v-if="key === 'archive'">
          <rect x="14.1" y="12.9" width="3.8" height="13" rx="1.2" fill="#FFF6E2"
                :stroke="FOLDER_EDGE" stroke-width=".7" />
          <path d="M14.3 15.7h3.4M14.3 18.1h3.4M14.3 20.5h3.4M14.3 22.9h3.4" stroke="#B9821F" stroke-width=".9" />
          <rect x="15" y="24.1" width="2" height="1.9" rx=".7" fill="#B9821F" />
        </g>
      </template>

      <!-- 云存储挂载点 -->
      <template v-else-if="key === 'cloud'">
        <path d="M22.6 24.6a5.7 5.7 0 0 0 .4-11.4 7.6 7.6 0 0 0-14.7-1.9 5.1 5.1 0 0 0 1 10.1z"
              fill="url(#ft-cloud-fill)" />
        <path d="M16.1 21.2v5.4M13.5 23.9l2.6-2.7 2.6 2.7" stroke="#FFFFFF" stroke-width="1.9"
              stroke-linecap="round" stroke-linejoin="round" />
      </template>

      <!-- 文件：Windows 白色折角纸张 -->
      <template v-else>
        <path d="M9.7 3.3h8.6l6.1 6.1v17.1a2.6 2.6 0 0 1-2.6 2.6H9.7a2.6 2.6 0 0 1-2.6-2.6V5.9a2.6 2.6 0 0 1 2.6-2.6z"
              fill="#FFFFFF" :stroke="PAGE_STROKE" stroke-width="1.1" />
        <path d="M18.3 3.5l6.1 6.1h-4.4a1.7 1.7 0 0 1-1.7-1.7z"
              :fill="PAGE_FOLD" :stroke="PAGE_STROKE" stroke-width=".9" />

        <g v-if="key === 'image'">
          <circle cx="13.3" cy="16.4" r="1.7" :fill="ink" />
          <path d="M10.4 24.8l4.3-5.5 3 3.7 2.4-2.6 3.2 4.4z" :fill="ink" />
        </g>
        <g v-else-if="key === 'video'">
          <path d="M13.7 14.8 21.6 19.6 13.7 24.4z" :fill="ink" stroke="#FFFFFF" stroke-width="1"
                stroke-linejoin="round" />
        </g>
        <g v-else-if="key === 'audio'">
          <path d="M14.8 23.4v-8l6.2-1.4v7.7" :stroke="ink" stroke-width="1.8"
                stroke-linecap="round" stroke-linejoin="round" />
          <circle cx="13" cy="23.7" r="2.1" :fill="ink" />
          <circle cx="19.2" cy="21.6" r="2.1" :fill="ink" />
        </g>
        <text v-else :x="16" :y="21.4" text-anchor="middle" :fill="ink"
              :font-size="labelSize" font-weight="700" letter-spacing=".1"
              font-family="'Segoe UI', -apple-system, Roboto, 'PingFang SC', sans-serif">{{ label }}</text>
      </template>
      </g>
    </svg>
  </span>
</template>
