<script setup>
/**
 * TextPreview —— 文本 / 代码预览器。
 * 取回内容后做语法高亮（highlight.js，仅注册常用语言以控制产物体积），大文件截断展示防卡顿。
 */
import { ref, computed, onMounted } from 'vue'
import hljs from 'highlight.js/lib/core'
// 只注册常用语言，避免把 1MB 的全量语法包打进产物
import javascript from 'highlight.js/lib/languages/javascript'
import typescript from 'highlight.js/lib/languages/typescript'
import python from 'highlight.js/lib/languages/python'
import json from 'highlight.js/lib/languages/json'
import css from 'highlight.js/lib/languages/css'
import xml from 'highlight.js/lib/languages/xml'
import markdown from 'highlight.js/lib/languages/markdown'
import bash from 'highlight.js/lib/languages/bash'
import sql from 'highlight.js/lib/languages/sql'
import yaml from 'highlight.js/lib/languages/yaml'
import go from 'highlight.js/lib/languages/go'
import java from 'highlight.js/lib/languages/java'
import cpp from 'highlight.js/lib/languages/cpp'
import rust from 'highlight.js/lib/languages/rust'
import php from 'highlight.js/lib/languages/php'
import ruby from 'highlight.js/lib/languages/ruby'
import ini from 'highlight.js/lib/languages/ini'
import { filesApi } from '../../api/index.js'
import { friendlyError } from '../../composables/useToast.js'

const LANGUAGES = { javascript, typescript, python, json, css, xml, markdown, bash, sql, yaml, go, java, cpp, rust, php, ruby, ini }
for (const [name, language] of Object.entries(LANGUAGES)) hljs.registerLanguage(name, language)

const props = defineProps({ item: Object })
const loading = ref(true)
const error = ref('')
const text = ref('')
const truncated = ref(false)
const encoding = ref('utf-8')

onMounted(async () => {
  try {
    const data = await filesApi.text(props.item.path)
    text.value = data.text
    truncated.value = data.truncated
    encoding.value = data.encoding
  } catch (err) { error.value = friendlyError(err) }
  finally { loading.value = false }
})

const highlighted = computed(() => {
  if (!text.value) return ''
  try { return hljs.highlightAuto(text.value).value }
  catch { return text.value.replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c])) }
})
const lineNumbers = computed(() => Array.from({ length: highlighted.value.split('\n').length }, (_, i) => i + 1).join('\n'))
</script>

<template>
  <div style="display:flex;flex-direction:column;min-height:100%;height:100%">
    <div v-if="truncated" style="padding:8px 14px;background:var(--accent-soft);color:var(--accent);font-size:var(--fs-xs)">
      文件过大，仅预览前部分内容 · 自动检测编码：{{ encoding }} · 如需完整内容请下载
    </div>
    <div v-if="loading" class="loading-state"><div class="spinner" /><span style="margin-top:12px">正在读取文本…</span></div>
    <div v-else-if="error" class="empty-state"><span style="color:var(--danger)">{{ error }}</span></div>
    <div v-else class="code-view">
      <div class="code-lines">{{ lineNumbers }}</div>
      <pre class="code-content" v-html="highlighted" />
    </div>
  </div>
</template>
