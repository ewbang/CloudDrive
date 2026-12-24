<script setup>
import { ref, onMounted } from 'vue'
import ConfirmDialog from './ConfirmDialog.vue'
import { formatDateTime } from '../utils/datetime.js'
import { formatBytes } from '../utils/fileEntries.js'
import { backupApi } from '../api/index.js'
import { friendlyError, toast } from '../composables/useToast.js'

const emit = defineEmits(['busy'])
const input = ref(null)
const selected = ref(null)
const busy = ref('')
const error = ref('')
const backups = ref([])
const deleting = ref('')

function load() {
  return run('load', async () => { backups.value = await backupApi.list() })
}
onMounted(load)

function create() {
  return run('create', async () => {
    backups.value = await backupApi.create()
    toast.success('备份已保存到服务器')
  })
}

function remove() {
  const name = deleting.value
  deleting.value = ''
  return run('delete', async () => {
    backups.value = await backupApi.remove(name)
    toast.success('备份已删除')
  })
}

async function run(action, fn) {
  if (busy.value) return
  busy.value = action
  emit('busy', true)
  error.value = ''
  try { await fn() }
  catch (err) { error.value = friendlyError(err) }
  finally { busy.value = ''; emit('busy', false) }
}

function download(name) {
  return run('download', async () => {
    const res = await backupApi.download(name)
    const link = document.createElement('a')
    link.href = URL.createObjectURL(await res.blob())
    link.download = name
    document.body.appendChild(link)
    link.click()
    link.remove()
    setTimeout(() => URL.revokeObjectURL(link.href), 30000)
  })
}

function choose(item) {
  error.value = ''
  selected.value = item
}
function pick(event) {
  const file = event.target.files[0]
  event.target.value = ''
  if (!file) return
  choose(null)
  return run('read', async () => {
    if (file.size > 128 * 1024 * 1024) throw new Error('数据库超过 128 MB，请使用离线恢复')
    if (await file.slice(0, 16).text() !== 'SQLite format 3\0') throw new Error('请选择有效的 SQLite 数据库')
    choose(file)
  })
}
function restore() {
  const item = selected.value
  if (!item) return
  return run('restore', async () => {
    await backupApi.restoreDatabase(item)
    try {
      localStorage.removeItem('cd-last-username')
      sessionStorage.setItem('cd-restored', '1')
    } catch { /* 禁用浏览器存储时仍然重新登录 */ }
    window.location.reload()
  })
}
</script>

<template>
  <section>
    <div class="settings-section-head">
      <h3>备份与恢复</h3>
      <p>备份站点设置、分享、收集记录和登录日志。网盘文件、.env 和 config.yaml 需另存。</p>
    </div>
    <div class="settings-card">
      <div class="backup-actions">
        <button class="btn btn-primary" :disabled="!!busy" @click="create">{{ busy === 'create' ? '备份中…' : '立即备份' }}</button>
        <button class="btn" :disabled="!!busy" @click="input.click()">选择备份恢复</button>
        <input ref="input" hidden type="file" accept=".db,.sqlite,.sqlite3" @change="pick" />
      </div>
      <p class="hint">换机只需导入这里下载的 .db，管理员账号和已保存的云存储凭据一起迁移。备份内含解密信息，请勿外传。</p>
      <div v-if="selected" class="backup-confirm" role="alert">
        <strong>确认恢复 {{ selected.name }}？</strong>
        <p>恢复会覆盖现有设置和记录。整库恢复后请使用备份中的账号重新登录。仅导入可信备份，网盘文件不会被替换。</p>
        <div class="backup-actions">
          <button class="btn" :disabled="!!busy" @click="choose(null)">取消</button>
          <button class="btn btn-danger" :disabled="!!busy" @click="restore">{{ busy === 'restore' ? '正在恢复…' : '确认恢复' }}</button>
        </div>
      </div>
      <p v-if="error" class="oss-notice error" role="alert">{{ error }}</p>
    </div>
    <div class="settings-card">
      <div class="backup-heading">
        <strong>备份列表（{{ backups.length }}）</strong>
        <button class="btn btn-sm" :disabled="!!busy" @click="load">刷新</button>
      </div>
      <p v-if="busy === 'load'" class="hint">正在读取备份…</p>
      <p v-else-if="!backups.length && !error" class="hint">暂无备份，点击「立即备份」生成数据库文件。</p>
      <div v-for="item in backups" :key="item.name" class="backup-row">
        <div class="backup-info">
          <div>{{ item.name }}</div>
          <span class="hint">{{ formatDateTime(item.createdAt) }} · {{ formatBytes(item.size) }}</span>
        </div>
        <button class="btn btn-sm" :disabled="!!busy" @click="download(item.name)">下载</button>
        <button class="btn btn-sm" style="color:var(--danger)" :disabled="!!busy" @click="deleting = item.name">删除</button>
      </div>
    </div>
    <ConfirmDialog :open="!!deleting" title="删除备份" message="只删除服务器上的这份备份，不影响当前数据库和网盘文件。"
      :items="[deleting]" confirm-text="确认删除" danger @confirm="remove" @close="deleting = ''" />
  </section>
</template>

<style scoped>
.backup-heading, .backup-row { display: flex; align-items: center; gap: 10px; }
.backup-heading { justify-content: space-between; padding-bottom: 12px; }
.backup-row { border-top: 1px solid var(--border); padding: 14px 0; }
.backup-info { flex: 1; min-width: 0; overflow-wrap: anywhere; line-height: 1.7; }
@media (max-width: 600px) {
  .backup-row { flex-wrap: wrap; }
  .backup-info { flex-basis: 100%; }
}
.backup-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; margin: 12px 0; }
.backup-confirm { margin-top: 18px; padding: 16px; background: var(--surface-2); border-radius: var(--radius); overflow-wrap: anywhere; }
</style>
