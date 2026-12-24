<script setup>
/**
 * ShareRecordsView —— 管理端的「分享记录」列表页。
 * 管理「可管理的分享」（短链 /s/<id> + 提取码 + 有效期）：查看浏览量、改码、续期、取消，
 * 也承接分享结果的入口。与「直链」(ShareDialog) 是两套机制——直链是一次性签发的裸地址。
 */
import { ref, computed, onMounted, watch } from 'vue'
import Icon from './Icon.vue'
import FileTypeIcon from './FileTypeIcon.vue'
import ConfirmDialog from './ConfirmDialog.vue'
import ShareEditDialog from './ShareEditDialog.vue'
import { shareRecordsApi } from '../api/index.js'
import { toast, friendlyError } from '../composables/useToast.js'
import { formatDateTime } from '../utils/datetime.js'

const emit = defineEmits(['open-file', 'go-files'])

const rows = ref([])
const stats = ref({ total: 0, active: 0, expired: 0, views: 0, downloads: 0 })
const loading = ref(true)
const error = ref('')
const keyword = ref('')
const status = ref('all')
const sortKey = ref('created')
const sortDir = ref('desc')
const selected = ref(new Set())

/* 分页：与后端 page/pageSize 对应，筛选或排序变化时回到第一页 */
const page = ref(1)
const pages = ref(1)
const total = ref(0)
const pageSize = 10
const reveal = ref(localStorage.getItem('cd-share-reveal') === '1')
const revealExceptions = ref(new Set())
function isRevealed(id) {
  return reveal.value !== revealExceptions.value.has(id)
}
function toggleRowReveal(id) {
  const exceptions = revealExceptions.value
  if (!exceptions.delete(id)) exceptions.add(id)
}

const editCfg = ref({ open: false, row: null })
const confirmCfg = ref({ open: false, message: '', count: 0, onConfirm: null, busy: false })

const STATUS = [
  { key: 'all', label: '全部' },
  { key: 'active', label: '有效' },
  { key: 'expired', label: '已过期' },
  { key: 'disabled', label: '已取消' }
]

async function load() {
  loading.value = true
  error.value = ''
  try {
    const data = await shareRecordsApi.list({
      keyword: keyword.value.trim(), status: status.value,
      sort: sortKey.value, dir: sortDir.value,
      page: page.value, pageSize
    })
    rows.value = data.items || []
    total.value = data.total || 0
    pages.value = data.pages || 1
    stats.value = data.stats || stats.value
    // 删空最后一页时自动退一页，避免停在空白页
    if (!rows.value.length && total.value > 0 && page.value > 1) {
      page.value = Math.min(pages.value, page.value - 1)
      return load()
    }
    // 失效的记录不再保留在选中集合里
    const alive = new Set(rows.value.map(r => r.id))
    selected.value = new Set([...selected.value].filter(id => alive.has(id)))
  } catch (err) { error.value = friendlyError(err) }
  finally { loading.value = false }
}

/* 条件变化后统一回到第一页，并清空跨页残留的选中项 */
function reload() {
  page.value = 1
  selected.value = new Set()
  load()
}

let timer = null
watch(keyword, () => { clearTimeout(timer); timer = setTimeout(reload, 260) })
watch(status, reload)
onMounted(load)
defineExpose({ load })

function goto(p) {
  const next = Math.min(pages.value, Math.max(1, p))
  if (next === page.value) return
  page.value = next
  selected.value = new Set()
  load()
}

/* 页码列表：页数多时首尾保留，中间用省略号，最多 7 个位置 */
const pageList = computed(() => {
  const n = pages.value
  const cur = page.value
  if (n <= 7) return Array.from({ length: n }, (_, i) => i + 1)
  const out = [1]
  const start = Math.max(2, cur - 1)
  const end = Math.min(n - 1, cur + 1)
  if (start > 2) out.push('…')
  for (let i = start; i <= end; i++) out.push(i)
  if (end < n - 1) out.push('…')
  out.push(n)
  return out
})

function toggleSort(key) {
  if (sortKey.value === key) sortDir.value = sortDir.value === 'asc' ? 'desc' : 'asc'
  else { sortKey.value = key; sortDir.value = key === 'name' ? 'asc' : 'desc' }
  reload()
}

const allChecked = computed(() => rows.value.length > 0 && rows.value.every(r => selected.value.has(r.id)))
const someChecked = computed(() => selected.value.size > 0 && !allChecked.value)
function toggleAll() {
  selected.value = allChecked.value ? new Set() : new Set(rows.value.map(r => r.id))
}
function toggleRow(id) {
  const next = new Set(selected.value)
  next.has(id) ? next.delete(id) : next.add(id)
  selected.value = next
}
function toggleReveal() {
  reveal.value = !reveal.value
  revealExceptions.value.clear()
  localStorage.setItem('cd-share-reveal', reveal.value ? '1' : '0')
}

async function copy(text, message = '已复制到剪贴板') {
  try { await navigator.clipboard.writeText(text); toast.success(message) }
  catch { toast.warn('复制失败，请手动选择文本') }
}
function shareText(row) {
  // 后端已把提取码拼进 url 的 ?pwd=，整段文本直接用，避免重复粘贴提取码
  if (row.shareText) return row.shareText
  return row.requireCode ? `链接: ${row.url} 提取码: ${row.code}` : `链接: ${row.url}`
}
function copySelected() {
  const list = rows.value.filter(r => selected.value.has(r.id))
  if (!list.length) return
  copy(list.map(shareText).join('\n'), `已复制 ${list.length} 条分享`)
}

function openEdit(row) { editCfg.value = { open: true, row } }
function openShare(row) { window.open(row.url, '_blank', 'noopener') }

function askRemove(row) {
  confirmCfg.value = {
    open: true, count: 1, busy: false,
    message: `取消分享后，链接「${row.url}」立即失效，已保存提取码的人将无法访问。`,
    onConfirm: async () => { await shareRecordsApi.remove(row.id); toast.success('已取消分享'); await load() }
  }
}
function askRemoveSelected() {
  const ids = [...selected.value]
  if (!ids.length) return
  confirmCfg.value = {
    open: true, count: ids.length, busy: false,
    message: `将取消 ${ids.length} 条分享，对应链接立即失效，且无法恢复。`,
    onConfirm: async () => { const r = await shareRecordsApi.removeMany(ids); toast.success(`已取消 ${r.removed} 条分享`); selected.value = new Set(); await load() }
  }
}
async function submitConfirm() {
  confirmCfg.value.busy = true
  try { await confirmCfg.value.onConfirm?.(); confirmCfg.value.open = false }
  catch (err) { toast.error(friendlyError(err)) }
  finally { confirmCfg.value.busy = false }
}

function statusChip(row) {
  if (row.status === 'disabled') return { text: '已取消', cls: 'danger' }
  if (row.status === 'expired') return { text: '已过期', cls: 'danger' }
  return null
}
const selCount = computed(() => selected.value.size)
const fmt = iso => (iso ? formatDateTime(iso) : '—')

function sortArrow(key) { return sortKey.value === key ? (sortDir.value === 'asc' ? 'up' : 'down') : '' }
</script>

<template>
  <div class="share-page">
    <div class="share-toolbar">
      <span class="share-stat">
        共 {{ stats.total }} 条 · 有效 {{ stats.active }} 条 · 累计浏览 {{ stats.views }} 次 · 累计下载 {{ stats.downloads }} 次
      </span>
      <div class="share-head-tools">
        <div class="search-box share-search">
          <Icon name="search" :size="16" />
          <input v-model="keyword" aria-label="搜索分享记录" placeholder="搜索文件名…">
          <button v-if="keyword" class="search-clear" aria-label="清空" @click="keyword = ''"><Icon name="close" :size="12" /></button>
        </div>
        <button class="icon-btn" title="刷新" @click="load"><Icon name="refresh" :size="18" /></button>
      </div>
    </div>

    <div class="share-filter-row">
      <div class="share-filter">
        <button v-for="s in STATUS" :key="s.key" class="share-filter-chip" :class="{ active: status === s.key }"
                @click="status = s.key">{{ s.label }}</button>
      </div>
      <button class="share-reveal" :title="reveal ? '隐藏提取码' : '显示提取码'" @click="toggleReveal">
        <Icon :name="reveal ? 'eyeOff' : 'eye'" :size="15" />{{ reveal ? '隐藏提取码' : '显示提取码' }}
      </button>
    </div>

    <div v-if="selCount" class="share-bulkbar">
      <span class="selection-label">已选 <b>{{ selCount }}</b> 条</span>
      <button class="icon-btn selection-exit" title="取消选择" @click="selected = new Set()"><Icon name="close" :size="14" /></button>
      <span class="actionbar-sep" />
      <button class="sel-btn" @click="copySelected"><Icon name="copy" :size="16" /><span>复制链接</span></button>
      <button class="sel-btn danger" @click="askRemoveSelected"><Icon name="trash" :size="16" /><span>取消分享</span></button>
    </div>

    <p class="share-tip">
      <Icon name="info" :size="14" />
      <span>已过期或被取消超过一年的记录会被自动清理；链接形如 <code>/s/&lt;编号&gt;?pwd=&lt;提取码&gt;</code>，对方打开后会自动填好提取码。</span>
    </p>

    <div v-if="loading && !rows.length" class="loading-state" style="padding:60px"><div class="spinner" /></div>
    <div v-else-if="error" class="empty-state">
      <Icon name="info" :size="30" />
      <p>{{ error }}</p>
      <button class="btn btn-sm" @click="load">重试</button>
    </div>

    <div v-else-if="!rows.length" class="empty-state share-empty">
      <div class="empty-art"><Icon name="share" :size="36" /></div>
      <strong>{{ keyword || status !== 'all' ? '没有符合筛选条件的分享' : '暂无分享记录' }}</strong>
      <p>{{ keyword || status !== 'all' ? '尝试调整关键词或筛选条件。' : '在文件上右键选择「生成分享链接」，提取码与有效期均可随时调整。' }}</p>
      <div class="empty-actions">
        <button v-if="keyword || status !== 'all'" class="btn btn-sm" @click="keyword = ''; status = 'all'">清除筛选</button>
        <button v-else class="btn btn-primary btn-sm" @click="emit('go-files')">
          <Icon name="folder" :size="15" />去选择文件
        </button>
      </div>
    </div>

    <div v-else class="share-table">
      <div class="share-tr share-th">
        <label class="share-check">
          <input type="checkbox" :checked="allChecked" :indeterminate.prop="someChecked" aria-label="全选" @change="toggleAll">
        </label>
        <span class="share-col-name">文件<span class="share-count">共 {{ total }} 个</span></span>
        <button class="share-col-sort" :class="{ active: sortKey === 'code' }" @click="toggleSort('code')">
          提取码<Icon :name="sortArrow('code') === 'up' ? 'chevronUp' : 'chevronDown'" :size="13" class="sort-arrow" />
        </button>
        <button class="share-col-sort share-col-num" :class="{ active: sortKey === 'views' }" @click="toggleSort('views')">
          浏览次数<Icon :name="sortArrow('views') === 'up' ? 'chevronUp' : 'chevronDown'" :size="13" class="sort-arrow" />
        </button>
        <button class="share-col-sort share-col-num" :class="{ active: sortKey === 'downloads' }" @click="toggleSort('downloads')">
          下载次数<Icon :name="sortArrow('downloads') === 'up' ? 'chevronUp' : 'chevronDown'" :size="13" class="sort-arrow" />
        </button>
        <button class="share-col-sort" :class="{ active: sortKey === 'expires' }" @click="toggleSort('expires')">
          有效期设置<Icon :name="sortArrow('expires') === 'up' ? 'chevronUp' : 'chevronDown'" :size="13" class="sort-arrow" />
        </button>
        <span class="share-col-time">到期时间</span>
        <button class="share-col-sort share-col-time" :class="{ active: sortKey === 'created' }" @click="toggleSort('created')">
          分享时间<Icon :name="sortArrow('created') === 'up' ? 'chevronUp' : 'chevronDown'" :size="13" class="sort-arrow" />
        </button>
        <span class="share-col-ops" />
      </div>

      <div v-for="row in rows" :key="row.id" class="share-tr" :class="{ dim: row.status !== 'active', picked: selected.has(row.id) }">
        <label class="share-check">
          <input type="checkbox" :checked="selected.has(row.id)" :aria-label="`选择 ${row.name}`" @change="toggleRow(row.id)">
        </label>
        <div class="share-col-name share-name">
          <FileTypeIcon :kind="row.isDir ? 'folder' : row.kind" :name="row.name" :is-dir="row.isDir" :size="34" />
          <div class="share-name-text">
            <button class="share-name-link" :title="row.path" @click="openEdit(row)">{{ row.name }}</button>
            <span class="share-name-path">{{ row.path }}</span>
            <span class="share-name-meta">
              <button v-if="row.requireCode" class="share-code-toggle" :aria-label="isRevealed(row.id) ? '隐藏提取码' : '显示提取码'" @click="toggleRowReveal(row.id)">
                提取码 {{ isRevealed(row.id) ? row.code : '••••' }}
                <Icon :name="isRevealed(row.id) ? 'eyeOff' : 'eye'" :size="13" />
              </button>
              <template v-else>公开分享</template>
              · 浏览 {{ row.views }} · 下载 {{ row.downloads }} · {{ row.expireLabel }}
            </span>
          </div>
          <span v-if="statusChip(row)" class="chip" :class="statusChip(row).cls">{{ statusChip(row).text }}</span>
        </div>
        <div class="share-code" :class="{ revealing: isRevealed(row.id) }">
          <template v-if="!row.requireCode"><span class="share-code-open">公开</span></template>
          <template v-else>
            <code>{{ isRevealed(row.id) ? row.code : '••••' }}</code>
            <button class="share-icon-mini" :title="isRevealed(row.id) ? '隐藏提取码' : '显示提取码'" @click="toggleRowReveal(row.id)">
              <Icon :name="isRevealed(row.id) ? 'eyeOff' : 'eye'" :size="13" />
            </button>
          </template>
        </div>
        <div class="share-col-num share-views">{{ row.views }} 次</div>
        <div class="share-col-num share-downloads">{{ row.downloads }} 次</div>
        <div class="share-expire">{{ row.expireLabel }}</div>
        <div class="share-col-time share-mtime">{{ row.expiresAt ? fmt(row.expiresAt) : '—' }}</div>
        <div class="share-col-time share-ctime">{{ fmt(row.createdAt) }}</div>
        <div class="share-col-ops share-ops">
          <button class="share-icon-mini" title="复制链接及提取码" @click="copy(shareText(row), '链接和提取码已复制')">
            <Icon name="copy" :size="15" />
          </button>
          <button class="share-icon-mini" title="打开分享页" @click="openShare(row)">
            <Icon name="eye" :size="15" />
          </button>
          <button class="share-icon-mini" title="修改提取码 / 有效期" @click="openEdit(row)">
            <Icon name="edit" :size="15" />
          </button>
          <button class="share-icon-mini danger" title="取消分享" @click="askRemove(row)">
            <Icon name="trash" :size="15" />
          </button>
        </div>
      </div>
    </div>

    <div v-if="pages > 1" class="share-pager">
      <span class="share-pager-info">
        共 {{ total }} 条 · 第 {{ page }} / {{ pages }} 页
      </span>
      <div class="share-pager-btns">
        <button class="pager-btn" :disabled="page <= 1" title="上一页" @click="goto(page - 1)">
          <Icon name="chevronLeft" :size="15" /><span class="pager-word">上一页</span>
        </button>
        <template v-for="(p, i) in pageList" :key="`${p}-${i}`">
          <span v-if="p === '…'" class="pager-gap">…</span>
          <button v-else class="pager-btn pager-num" :class="{ active: p === page }"
                  :aria-current="p === page ? 'page' : undefined" @click="goto(p)">{{ p }}</button>
        </template>
        <button class="pager-btn" :disabled="page >= pages" title="下一页" @click="goto(page + 1)">
          <span class="pager-word">下一页</span><Icon name="chevronRight" :size="15" />
        </button>
      </div>
    </div>

    <ShareEditDialog :open="editCfg.open" :row="editCfg.row" @close="editCfg.open = false" @saved="load" />

    <ConfirmDialog :open="confirmCfg.open" title="取消分享" :message="confirmCfg.message"
      :confirm-text="confirmCfg.count > 1 ? `取消 ${confirmCfg.count} 条` : '取消分享'" danger
      :busy="confirmCfg.busy" @confirm="submitConfirm" @close="confirmCfg.open = false" />
  </div>
</template>
