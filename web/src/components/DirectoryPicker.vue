<script setup>
import { ref, watch, computed } from 'vue'
import Modal from './Modal.vue'
import Icon from './Icon.vue'
import FileTypeIcon from './FileTypeIcon.vue'
import { filesApi } from '../api/index.js'
import { toast, friendlyError } from '../composables/useToast.js'

const props = defineProps({ open: Boolean, startPath: { type: String, default: '/' }, title: { type: String, default: '选择目标目录' } })
const emit = defineEmits(['confirm', 'close'])

const path = ref('/')
const folders = ref([])
const mounts = ref([])
const loading = ref(false)

const mountNames = computed(() => Object.fromEntries((mounts.value || []).map(m => [m.path, m.name])))

const crumbs = computed(() => {
  const parts = path.value.split('/').filter(Boolean)
  const out = [{ name: '根目录', path: '/' }]
  let cur = ''
  for (const p of parts) { cur += '/' + p; out.push({ name: mountNames.value[cur] || p, path: cur }) }
  return out
})

async function load(p = '/') {
  loading.value = true
  try {
    const data = await filesApi.list(p, false)
    folders.value = data.entries.filter(e => e.isDir)
    mounts.value = data.mounts || []
    path.value = p
  } catch (err) { toast.error(friendlyError(err)) }
  finally { loading.value = false }
}

/**
 * 主列表刻意不显示子挂载点（云存储入口走侧边栏），但「移动到 / 复制到」
 * 必须能选到云端目录，所以这里把挂载点单独补成可进入的行。
 */
const visibleFolders = computed(() => {
  const rows = folders.value.map(f => ({ ...f, isMount: false }))
  for (const m of mounts.value) {
    if (!m || m.path === path.value) continue
    const parent = m.path.slice(0, m.path.lastIndexOf('/')) || '/'
    if (parent !== path.value) continue
    if (rows.some(r => r.path === m.path)) continue
    rows.push({ name: m.name, path: m.path, isDir: true, isMount: true, available: m.available })
  }
  return rows
})

watch(() => props.open, opened => { if (opened) load(props.startPath || '/') })
</script>

<template>
  <Modal :open="open" :title="title" icon="move" @close="emit('close')">
    <div class="breadcrumb" style="margin-bottom:10px">
      <button v-for="(c, i) in crumbs" :key="c.path" class="crumb" :class="{ current: i === crumbs.length - 1 }" @click="load(c.path)">
        {{ c.name }}<span v-if="i < crumbs.length - 1" class="crumb-sep">/</span>
      </button>
    </div>
    <div class="dir-tree">
      <div v-if="loading" class="loading-state" style="padding:24px"><div class="spinner" /></div>
      <template v-else>
        <button v-if="path !== '/'" class="dir-row" @click="load(crumbs[crumbs.length - 2].path)">
          <Icon name="arrowLeft" :size="16" />返回上一级
        </button>
        <button v-for="f in visibleFolders" :key="f.path" class="dir-row" @click="load(f.path)">
          <FileTypeIcon :kind="f.isMount ? 'cloud' : 'folder'" :is-dir="!f.isMount" :name="f.name" :size="24" /><span style="flex:1">{{ f.name }}</span><Icon name="chevronRight" :size="15" />
        </button>
        <div v-if="!visibleFolders.length" class="hint" style="padding:16px;text-align:center">此目录暂无子文件夹</div>
      </template>
    </div>
    <p class="hint" style="margin-top:10px">目标目录：<strong style="color:var(--primary)">{{ path }}</strong></p>
    <template #footer>
      <button class="btn" @click="emit('close')">取消</button>
      <button class="btn btn-primary" @click="emit('confirm', path)"><Icon name="check" :size="16" />选择此目录</button>
    </template>
  </Modal>
</template>
