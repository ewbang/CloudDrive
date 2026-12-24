<script setup>
/**
 * MarkdownPreview —— Markdown 预览器。
 * 用 marked 解析、DOMPurify 净化后再渲染，杜绝渲染型 XSS；图片与链接走站内预览规则。
 */
import { ref, computed, onMounted } from 'vue'
import { marked } from 'marked'
import DOMPurify from 'dompurify'
import { filesApi } from '../../api/index.js'
import { friendlyError } from '../../composables/useToast.js'

const props = defineProps({ item: Object })
const loading = ref(true)
const error = ref('')
const source = ref('')
const truncated = ref(false)

onMounted(async () => {
  try {
    const data = await filesApi.text(props.item.path)
    source.value = data.text
    truncated.value = data.truncated
  } catch (err) { error.value = friendlyError(err) }
  finally { loading.value = false }
})

function resolveRelative(src) {
  if (/^(https?:|data:|mailto:|\/|#)/i.test(src)) return src
  const dir = props.item.path.slice(0, props.item.path.lastIndexOf('/')) || ''
  const clean = src.split('#')[0]
  const hash = src.includes('#') ? '#' + src.split('#').slice(1).join('#') : ''
  return '/d' + (dir === '/' ? '' : dir) + '/' + clean + hash
}

const html = computed(() => {
  if (!source.value) return ''
  let raw = marked.parse(source.value, { gfm: true, breaks: false })
  raw = raw.replace(/src="([^"]+)"/g, (m, src) => `src="${resolveRelative(src)}"`)
  raw = raw.replace(/href="([^"]+)"/g, (m, href) => `href="${resolveRelative(href)}"`)
  return DOMPurify.sanitize(raw, { ADD_ATTR: ['target'] })
})
</script>

<template>
  <div style="min-height:100%;display:flex;flex-direction:column">
    <div v-if="truncated" style="padding:8px 14px;background:var(--accent-soft);color:var(--accent);font-size:var(--fs-xs)">文件过大，仅渲染部分内容</div>
    <div v-if="loading" class="loading-state"><div class="spinner" /><span style="margin-top:12px">正在渲染 Markdown…</span></div>
    <div v-else-if="error" class="empty-state"><span style="color:var(--danger)">{{ error }}</span></div>
    <div v-else class="md-doc markdown-body" style="max-height:none" v-html="html" />
  </div>
</template>
