<script setup>
/**
 * CollectView —— 管理端的「文件收集」列表页。
 * 列出所有收集任务、查看提交记录、新建/编辑/暂停/删除；与 PublicShareView 对称：
 * 一个是把文件收进来（收集），一个是把文件送出去（分享）。
 */
import { ref, computed, onMounted } from 'vue'
import Icon from './Icon.vue'
import Modal from './Modal.vue'
import ConfirmDialog from './ConfirmDialog.vue'
import CollectDialog from './CollectDialog.vue'
import { collectsApi, shareApi } from '../api/index.js'
import { toast, friendlyError } from '../composables/useToast.js'
import { formatBytes } from '../utils/fileEntries.js'
import { formatDateTime } from '../utils/datetime.js'

const rows = ref([])
const loading = ref(true)
const keyword = ref('')
const status = ref('all')

const dialog = ref({ open: false, item: null })
const itemsCfg = ref({ open: false, row: null, list: [], total: 0, loading: false })
const qrCfg = ref({ open: false, row: null, src: '' })
const confirmCfg = ref({ open: false, row: null, busy: false })

const SEGMENTS = [
  { key: 'all', label: '全部' },
  { key: 'active', label: '收件中' },
  { key: 'disabled', label: '已暂停' },
  { key: 'expired', label: '已过期' }
]

const statusMeta = row => ({
  active: { label: '收件中', cls: 'success' },
  disabled: { label: '已暂停', cls: '' },
  expired: { label: '已过期', cls: 'danger' }
}[row.status] || { label: row.status, cls: '' })

/* 任务量级很小，一次取回后在前端筛选：输入即时生效，也能直接算出各状态的数量 */
async function load() {
  loading.value = true
  try {
    const data = await collectsApi.list({ pageSize: 100 })
    rows.value = data.items || []
  } catch (err) {
    toast.error(friendlyError(err))
  } finally {
    loading.value = false
  }
}

onMounted(load)
defineExpose({ load })

const counts = computed(() => {
  const out = { all: rows.value.length, active: 0, disabled: 0, expired: 0 }
  for (const r of rows.value) if (out[r.status] !== undefined) out[r.status]++
  return out
})

const filtered = computed(() => {
  const kw = keyword.value.trim().toLowerCase()
  return rows.value.filter(r => {
    if (status.value !== 'all' && r.status !== status.value) return false
    if (!kw) return true
    return [r.name, r.description, r.path].some(v => String(v || '').toLowerCase().includes(kw))
  })
})

const filtering = computed(() => !!keyword.value.trim() || status.value !== 'all')

function openCreate() { dialog.value = { open: true, item: null } }
function openEdit(row) { dialog.value = { open: true, item: row } }

async function copyInvite(row) {
  try {
    await navigator.clipboard.writeText(row.inviteText)
    toast.success(row.requireCode ? '链接与访问码已复制' : '链接已复制')
  } catch { toast.warn('复制失败，请手动选择文本') }
}

async function openQr(row) {
  qrCfg.value = { open: true, row, src: '' }
  try { qrCfg.value.src = (await shareApi.qr(row.url, 320)).dataUrl } catch { qrCfg.value.src = '' }
}

async function openItems(row) {
  itemsCfg.value = { open: true, row, list: [], total: 0, loading: true }
  try {
    const data = await collectsApi.items(row.id, { pageSize: 100 })
    itemsCfg.value.list = data.items || []
    itemsCfg.value.total = data.total || 0
  } catch (err) {
    toast.error(friendlyError(err))
  } finally {
    itemsCfg.value.loading = false
  }
}

async function toggle(row) {
  try {
    await collectsApi.update(row.id, { disabled: row.status === 'active' })
    toast.success(row.status === 'active' ? '已暂停收件' : '已恢复收件')
    load()
  } catch (err) { toast.error(friendlyError(err)) }
}

async function remove() {
  const row = confirmCfg.value.row
  confirmCfg.value.busy = true
  try {
    await collectsApi.remove(row.id)
    toast.success('收集任务已删除')
    confirmCfg.value.open = false
    load()
  } catch (err) { toast.error(friendlyError(err)) }
  finally { confirmCfg.value.busy = false }
}

function downloadQr() {
  if (!qrCfg.value.src) return
  const a = document.createElement('a')
  a.href = qrCfg.value.src
  a.download = `${qrCfg.value.row?.name || 'collect'}-qrcode.png`
  document.body.appendChild(a); a.click(); a.remove()
}
</script>

<template>
  <div class="collect-page">
    <div class="collect-head">
      <p class="collect-desc">为外部人员提供免登录的上传入口：对方打开链接即可提交，文件直接存入你指定的文件夹。</p>
      <button class="btn btn-primary" @click="openCreate"><Icon name="plus" :size="16" />新建收集</button>
    </div>

    <div class="collect-toolbar">
      <div class="collect-seg" role="group" aria-label="按状态筛选">
        <button v-for="s in SEGMENTS" :key="s.key" type="button"
                class="collect-seg-btn" :class="{ active: status === s.key }"
                @click="status = s.key">
          {{ s.label }}<i>{{ counts[s.key] }}</i>
        </button>
      </div>
      <div class="search-box collect-search">
        <Icon name="search" :size="16" />
        <input v-model="keyword" class="input" placeholder="搜索名称、说明或文件夹" />
      </div>
      <button class="icon-btn collect-refresh" title="刷新列表" aria-label="刷新列表" @click="load">
        <Icon name="refresh" :size="16" />
      </button>
      <span class="collect-count">{{ filtered.length }} 个任务</span>
    </div>

    <div v-if="loading" class="loading-state"><div class="spinner" /></div>

    <div v-else-if="!filtered.length" class="empty-state">
      <div class="empty-art"><Icon name="inbox" :size="42" /></div>
      <strong>{{ filtering ? '没有符合条件的收集任务' : '还没有创建收集任务' }}</strong>
      <span>{{ filtering ? '换个关键词或状态再试一次。' : '创建任务后把链接发给对方，提交的文件会自动归档到你指定的文件夹。' }}</span>
      <div v-if="!filtering" class="empty-actions">
        <button class="btn btn-primary" @click="openCreate"><Icon name="plus" :size="16" />新建收集</button>
      </div>
    </div>

    <div v-else class="collect-grid">
      <article v-for="row in filtered" :key="row.id" class="collect-card" :class="`is-${row.status}`">
        <header class="collect-card-head">
          <span class="collect-card-icon"><Icon name="inbox" :size="17" /></span>
          <div class="collect-card-title">
            <strong :title="row.name">{{ row.name }}</strong>
            <span class="collect-card-path" :title="row.path">
              存入 {{ row.path === '/' ? '根目录' : row.path }}
            </span>
          </div>
          <span class="chip" :class="statusMeta(row).cls">
            <i class="collect-dot" />{{ statusMeta(row).label }}
          </span>
        </header>

        <p class="collect-card-desc" :class="{ 'is-empty': !row.description }">
          {{ row.description || '未填写收集说明' }}
        </p>

        <div class="collect-figures">
          <div class="collect-figure">
            <strong class="num">{{ row.files }}</strong>
            <span>已收文件</span>
          </div>
          <div class="collect-figure">
            <strong class="num">{{ formatBytes(row.bytes) }}</strong>
            <span>合计大小</span>
          </div>
          <div class="collect-figure">
            <strong class="num is-code">{{ row.requireCode ? row.code : '无需' }}</strong>
            <span>访问码</span>
          </div>
        </div>

        <div class="collect-link">
          <code :title="row.url">{{ row.url }}</code>
          <button class="share-icon-mini" title="复制链接与访问码" aria-label="复制链接" @click="copyInvite(row)">
            <Icon name="copy" :size="14" />
          </button>
          <button class="share-icon-mini" title="二维码" aria-label="二维码" @click="openQr(row)">
            <Icon name="qr" :size="14" />
          </button>
        </div>

        <p class="collect-card-foot">
          <span><Icon name="clock" :size="12" />{{ row.expireLabel }}</span>
          <span><Icon name="document" :size="12" />上限 {{ row.maxSizeLabel }}</span>
        </p>

        <div class="collect-actions">
          <button class="btn btn-sm" @click="openItems(row)"><Icon name="list" :size="14" />提交记录</button>
          <button class="btn btn-sm" @click="openEdit(row)"><Icon name="edit" :size="14" />编辑</button>
          <button class="btn btn-sm" :disabled="row.status === 'expired'" @click="toggle(row)">
            <Icon :name="row.status === 'active' ? 'pause' : 'play'" :size="14" />{{ row.status === 'active' ? '暂停' : '启用' }}
          </button>
          <button class="btn btn-sm collect-danger collect-del" title="删除任务" aria-label="删除任务"
                  @click="confirmCfg = { open: true, row, busy: false }">
            <Icon name="trash" :size="14" />
          </button>
        </div>
      </article>
    </div>

    <CollectDialog :open="dialog.open" :item="dialog.item" @close="dialog.open = false" @saved="load" />

    <!-- 提交记录 -->
    <Modal :open="itemsCfg.open" :title="`提交记录 · ${itemsCfg.row?.name || ''}`" icon="list" wide @close="itemsCfg.open = false">
      <div v-if="itemsCfg.loading" class="loading-state"><div class="spinner" /></div>
      <div v-else-if="!itemsCfg.list.length" class="empty-state collect-items-empty">
        <div class="empty-art"><Icon name="inbox" :size="34" /></div>
        <strong>还没有收到文件</strong>
        <span>把链接发给对方后，每次提交都会记录在这里。</span>
      </div>
      <div v-else class="collect-items">
        <div class="collect-items-sum">
          <span>共 <b>{{ itemsCfg.total }}</b> 个文件</span>
          <span class="sep">·</span>
          <span>合计 {{ formatBytes(itemsCfg.row?.bytes || 0) }}</span>
          <span class="sep">·</span>
          <span>已存入「{{ itemsCfg.row?.path }}」</span>
        </div>
        <div class="collect-items-head">
          <span>文件</span><span class="is-right">大小</span><span>留言</span><span>来源 IP</span><span>提交时间</span>
        </div>
        <div v-for="it in itemsCfg.list" :key="it.id" class="collect-items-row">
          <span class="collect-item-name" :title="it.path">{{ it.name }}</span>
          <span class="is-right num">{{ formatBytes(it.size) }}</span>
          <span :title="it.note" class="collect-item-note">{{ it.note || '—' }}</span>
          <span class="collect-item-ip">{{ it.ip || '—' }}</span>
          <span class="num">{{ formatDateTime(it.createdAt) }}</span>
        </div>
      </div>
    </Modal>

    <!-- 二维码 -->
    <Modal :open="qrCfg.open" title="收集链接二维码" icon="qr" @close="qrCfg.open = false">
      <div class="collect-qr">
        <img v-if="qrCfg.src" :src="qrCfg.src" alt="收集链接二维码" />
        <div v-else class="loading-state"><div class="spinner" /></div>
        <p class="hint">{{ qrCfg.row?.requireCode ? '扫码后需输入访问码才能提交' : '扫码即可直接提交文件' }}</p>
        <code class="collect-qr-url">{{ qrCfg.row?.url }}</code>
      </div>
      <template #footer>
        <button class="btn" @click="qrCfg.open = false">关闭</button>
        <button class="btn btn-primary" :disabled="!qrCfg.src" @click="downloadQr"><Icon name="download" :size="16" />下载二维码</button>
      </template>
    </Modal>

    <ConfirmDialog :open="confirmCfg.open" title="删除收集任务"
      :message="`删除后链接「${confirmCfg.row?.url || ''}」立即失效，提交记录一并清除；已收到的文件仍保留在「${confirmCfg.row?.path || ''}」中，不会被删除。`"
      confirm-text="删除" danger :busy="confirmCfg.busy"
      @confirm="remove" @close="confirmCfg.open = false" />
  </div>
</template>
