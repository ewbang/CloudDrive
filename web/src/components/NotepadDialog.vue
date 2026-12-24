<script setup>
import { computed, onMounted, onBeforeUnmount, ref, watch } from 'vue'
import Modal from './Modal.vue'
import PromptDialog from './PromptDialog.vue'
import Icon from './Icon.vue'
import ConfirmDialog from './ConfirmDialog.vue'
import { uploadFile } from '../api/index.js'
import { friendlyError, toast } from '../composables/useToast.js'

const props = defineProps({ user: String, directory: String })
const emit = defineEmits(['close', 'saved'])
const key = 'cd-notepad-v1:' + props.user
const title = ref('')
const text = ref('')
const editor = ref(null)
const busy = ref(false)
const destination = ref('')
const clearing = ref(false)
const error = ref('')
const status = ref('')
let timer
let dirty = false
try {
  const draft = JSON.parse(localStorage.getItem(key))
  if (typeof draft?.text === 'string' && typeof draft.title === 'string') {
    text.value = draft.text
    title.value = draft.title
    status.value = '已恢复本机草稿'
  }
} catch { status.value = '无法读取本机草稿' }

const filename = computed(() => (title.value.trim().replace(/\.txt$/i, '').trim() || '未命名笔记') + '.txt')
const count = computed(() => Array.from(text.value).length)
function persist() {
  clearTimeout(timer)
  if (!dirty) return
  try {
    if (text.value || title.value) localStorage.setItem(key, JSON.stringify({ title: title.value, text: text.value }))
    else localStorage.removeItem(key)
    dirty = false
    status.value = text.value || title.value ? '草稿已存到本机' : ''
  } catch { status.value = '本机草稿保存失败，请下载或保存到网盘' }
}
watch([title, text], () => {
  dirty = true
  error.value = ''
  status.value = '正在保存草稿…'
  clearTimeout(timer)
  timer = setTimeout(persist, 300)
}, { flush: 'sync' })

function close() {
  if (busy.value) return
  persist()
  if (!dirty || window.confirm('本机草稿保存失败，仍要关闭吗？')) emit('close')
}
function clear() {
  title.value = ''
  text.value = ''
  persist()
  clearing.value = false
  editor.value?.focus()
}
function requestName(target) {
  if (busy.value || clearing.value || destination.value) return
  if (!text.value.trim()) { error.value = '请先输入正文'; return }
  error.value = ''
  destination.value = target
}
function cancelName() {
  if (busy.value) return
  destination.value = ''
  error.value = ''
  editor.value?.focus()
}
function makeFile(value) {
  const stem = value.trim().replace(/\.txt$/i, '').trim()
  if (!stem || /^\.+$/.test(stem)) { error.value = '请输入有效的文件名'; return }
  const name = stem + '.txt'
  if (!text.value.trim()) { error.value = '请先输入正文'; return }
  if (/[\\/:*?"<>|\u0000-\u001f]/.test(name) || new Blob([name]).size > 255) {
    error.value = '文件名过长或包含不支持的字符，请修改文件名'
    return
  }
  return new File([text.value], name, { type: 'text/plain;charset=utf-8' })
}
function download(file) {
  const a = document.createElement('a')
  a.href = URL.createObjectURL(file)
  a.download = file.name
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 30000)
}
async function save(value) {
  if (busy.value || !destination.value) return
  const file = makeFile(value)
  if (!file) return
  if (destination.value === 'download') {
    download(file)
    cancelName()
    return
  }
  persist()
  busy.value = true
  error.value = ''
  try {
    const result = await uploadFile({ file, name: file.name, path: props.directory, conflict: 'rename' })
    if (!result?.path || result.skipped) throw new Error('文件未保存，请修改文件名后重试')
    destination.value = ''
    emit('saved', result.path)
    toast.success('已保存到 ' + result.path)
    emit('close')
  } catch (err) { error.value = friendlyError(err) }
  finally { busy.value = false }
}
function shortcut(event) {
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
    event.preventDefault()
    if (!event.repeat && !event.isComposing) requestName('drive')
  }
}
onMounted(() => {
  editor.value?.focus()
  window.addEventListener('pagehide', persist)
  window.addEventListener('keydown', shortcut)
})
onBeforeUnmount(() => {
  persist()
  window.removeEventListener('pagehide', persist)
  window.removeEventListener('keydown', shortcut)
})
</script>

<template>
  <Modal open wide icon="edit" title="在线记事本" @close="close">
    <div class="note">
      <div class="title-row">
        <input v-model="title" aria-label="笔记标题" placeholder="未命名笔记" maxlength="120" :readonly="busy">
        <span>TXT</span>
      </div>
      <textarea ref="editor" v-model="text" aria-label="笔记正文" placeholder="写下想法，或粘贴一段文字…" :readonly="busy" />
      <div class="meta"><span>{{ count }} 字符</span><span>{{ status || '草稿仅保存在此浏览器' }}</span></div>
      <div class="target"><Icon name="folder" :size="16" /><span :title="directory">保存到 {{ directory }}</span> · 重名自动改名</div>
      <div v-if="error && !destination" class="error" role="alert">{{ error }}</div>
    </div>
    <template #footer>
      <button class="clear-note" :disabled="busy || (!text && !title)" @click="clearing = true">清空</button>
      <button class="btn" :disabled="!text || busy" @click="requestName('download')"><Icon name="download" :size="16" />下载 TXT</button>
      <button class="btn btn-primary" title="保存到网盘 (Ctrl / ⌘ + S)" :disabled="!text || busy" @click="requestName('drive')">
        <Icon name="upload" :size="16" />{{ busy ? '保存中…' : '保存到网盘' }}
      </button>
    </template>
  </Modal>
  <PromptDialog :open="!!destination" :title="destination === 'drive' ? '保存到网盘' : '下载 TXT'"
    label="文件名" :value="filename" :busy="busy" :error="error"
    :hint="destination === 'drive' ? '保存到 ' + directory + '，自动补全 .txt，重名时自动改名。' : '自动补全 .txt 扩展名。'"
    :confirm-text="destination === 'drive' ? '保存' : '下载'" @submit="save" @close="cancelName" />
  <ConfirmDialog :open="clearing" title="清空笔记" message="将清空标题、正文和本机草稿，已保存的网盘文件不受影响。" confirm-text="清空" danger @confirm="clear" @close="clearing = false" />
</template>

<style scoped>
.note { display: grid; gap: 12px; min-width: 0; grid-template-columns: minmax(0, 1fr); }
.title-row, .meta, .target { display: flex; gap: 8px; align-items: center; font-size: var(--fs-sm); color: var(--text-muted); }
.title-row span { background: var(--surface-3); padding: 3px 7px; border-radius: 5px; }
.note input, .note textarea { font: inherit; color: var(--text); background: transparent; border: 0; width: 100%; min-width: 0; }
.note input { font-size: 19px; font-weight: 600; padding: 5px 0; }
.note textarea { resize: vertical; min-height: 130px; height: clamp(150px, 38dvh, 440px); line-height: 1.85; padding: 14px; border-radius: var(--radius-sm); border: 1px solid var(--border); background: var(--surface-2); }
.note textarea:focus { outline: 2px solid var(--primary-soft-2); border-color: var(--primary); }
.meta { justify-content: space-between; flex-wrap: wrap; }
.target { white-space: nowrap; color: var(--text-soft); }
.target span { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.error { color: var(--danger); }
.clear-note { margin-right: auto; border: none; padding: 7px 4px; background: transparent; color: var(--text-muted); cursor: pointer; }
.clear-note:hover:enabled { color: var(--danger); }
.clear-note:disabled { opacity: .5; cursor: default; }
@media (max-width: 480px) {
  .btn { padding-inline: 6px; font-size: 13px; white-space: nowrap; }
}
</style>
