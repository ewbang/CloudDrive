<script setup>
import { ref, computed, onMounted, onUnmounted, watch } from 'vue'
import Icon from './Icon.vue'
import ConfirmDialog from './ConfirmDialog.vue'
import { loginLogsApi } from '../api/index.js'
import { toast, friendlyError } from '../composables/useToast.js'
import { formatDateTime } from '../utils/datetime.js'

/**
 * 登录日志：谁、在什么时间、从哪个 IP 与地点、用什么浏览器/系统登录的。
 * 服务端在登录成功 / 密码错误 / 验证码错误 / 锁定 / 登出时写入，这里只负责展示与筛选。
 */

const rows = ref([])
const stats = ref({ total: 0, success: 0, failed: 0, todaySuccess: 0, todayFailed: 0, ips: 0, lastFailAt: null, daily: [] })
const loading = ref(true)
const error = ref('')
const keyword = ref('')
const result = ref('all')
const range = ref('all')
const page = ref(1)
const pageSize = 10
const total = ref(0)
const pages = ref(1)

const confirmCfg = ref({ open: false, mode: 'old', message: '', busy: false })

const RESULTS = [
  { key: 'all', label: '全部' },
  { key: 'success', label: '成功' },
  { key: 'failed', label: '密码错误' },
  { key: 'captcha', label: '验证码错误' },
  { key: 'logout', label: '退出登录' }
]

const RANGES = [
  { key: 'all', label: '全部时间' },
  { key: '24h', label: '24 小时' },
  { key: '7d', label: '7 天' },
  { key: '30d', label: '30 天' }
]

const RESULT_META = {
  success: { label: '成功', cls: 'success' },
  failed: { label: '密码错误', cls: 'danger' },
  captcha: { label: '验证码错误', cls: 'accent' },
  locked: { label: '已锁定', cls: 'danger' },
  logout: { label: '退出登录', cls: '' }
}

function resultMeta(r) { return RESULT_META[r] || { label: r || '未知', cls: '' } }

async function loadList({ silent = false } = {}) {
  if (!silent) loading.value = true
  error.value = ''
  try {
    const data = await loginLogsApi.list({
      page: page.value, pageSize,
      result: result.value, range: range.value, keyword: keyword.value.trim()
    })
    rows.value = data.rows || []
    total.value = data.total || 0
    pages.value = data.pages || 1
  } catch (err) { error.value = friendlyError(err) }
  finally { loading.value = false }
}

async function loadStats() {
  try { stats.value = await loginLogsApi.stats() } catch { /* 统计失败不影响列表 */ }
}

async function loadAll() { await Promise.all([loadList(), loadStats()]) }

let timer = null
watch(keyword, () => {
  clearTimeout(timer)
  timer = setTimeout(() => { page.value = 1; loadList() }, 260)
})
watch([result, range], () => { page.value = 1; loadList() })
watch(page, () => loadList())

function goto(p) {
  const next = Math.min(pages.value, Math.max(1, p))
  if (next !== page.value) page.value = next
}

function refresh() { loadAll(); toast.success('已刷新登录日志') }

/* 页面停留时静默轮询，新登录/失败能自动出现；标签页不可见时跳过 */
let poll = null
onMounted(() => {
  loadAll()
  poll = setInterval(() => {
    if (document.visibilityState === 'visible') { loadList({ silent: true }); loadStats() }
  }, 45000)
})
onUnmounted(() => { clearInterval(poll); clearTimeout(timer) })
defineExpose({ load: loadAll })

/* ---------------- 展示格式化 ---------------- */

/** 表格时间列：全站统一「2026-11-12 21:09:38」，副行留空（相对时间只在概览卡片里用）。 */
function when(ts) {
  return { main: formatDateTime(ts), sub: '' }
}

function clientLine(row) {
  const browser = [row.browser, row.browserVersion].filter(Boolean).join(' ')
  return { browser: browser || '未知浏览器', meta: [row.os, row.device].filter(Boolean).join(' · ') }
}

function lastFailText() {
  if (!stats.value.lastFailAt) return '暂无'
  // 与全站保持一致给完整时间；卡片宽度靠 .log-kpi-time 的字号收窄来容纳
  return formatDateTime(stats.value.lastFailAt)
}

/** 相对时间：避免「最近一次失败」的卡片里主副两行显示同一个时间。 */
function relative(ts) {
  const diff = Date.now() - ts
  if (diff < 60_000) return '刚刚'
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`
  return `${Math.floor(diff / 86_400_000)} 天前`
}

const trendMax = computed(() => {
  const list = stats.value.daily || []
  return Math.max(1, ...list.map(d => Math.max(d.success, d.failed)))
})

/** 用像素而不是百分比：柱状区高度固定 46px，百分比在自动高度的卡片里会被压扁。 */
function barHeight(n) { return `${Math.max(n ? 6 : 2, Math.round((n / trendMax.value) * 36))}px` }

async function copyIp(ip) {
  try { await navigator.clipboard.writeText(ip); toast.success(`已复制 ${ip}`) }
  catch { toast.error('复制失败，请手动选择文本') }
}

function askClear(mode) {
  Object.assign(confirmCfg.value, {
    open: true, mode, busy: false,
    message: mode === 'all'
      ? '将删除全部登录日志（约 ' + stats.value.total + ' 条），此操作不可恢复，但不会影响账户与文件。'
      : '将删除 30 天前的登录记录，最近 30 天的记录会保留。'
  })
}

async function doClear() {
  confirmCfg.value.busy = true
  try {
    const res = await loginLogsApi.clear(confirmCfg.value.mode === 'all' ? '' : '30d')
    confirmCfg.value.open = false
    page.value = 1
    await loadAll()
    toast.success(res.removed ? `已删除 ${res.removed} 条日志` : '没有需要清理的记录')
  } catch (err) { toast.error(friendlyError(err)) }
  finally { confirmCfg.value.busy = false }
}
</script>

<template>
  <div class="log-page">
    <!-- 概览：4 张指标卡 + 近 7 天趋势 -->
    <div class="log-overview">
      <div class="log-kpis">
        <div class="log-kpi">
          <span class="log-kpi-label">今日成功</span>
          <strong class="log-kpi-value">{{ stats.todaySuccess }}</strong>
          <span class="log-kpi-sub">累计 {{ stats.success }} 次</span>
        </div>
        <div class="log-kpi" :class="{ alert: stats.todayFailed > 0 }">
          <span class="log-kpi-label">今日失败</span>
          <strong class="log-kpi-value">{{ stats.todayFailed }}</strong>
          <span class="log-kpi-sub">累计 {{ stats.failed }} 次</span>
        </div>
        <div class="log-kpi">
          <span class="log-kpi-label">来源 IP</span>
          <strong class="log-kpi-value">{{ stats.ips }}</strong>
          <span class="log-kpi-sub">共 {{ stats.total }} 条记录</span>
        </div>
        <div class="log-kpi">
          <span class="log-kpi-label">最近一次失败</span>
          <strong class="log-kpi-value log-kpi-time">{{ lastFailText() }}</strong>
          <span class="log-kpi-sub">{{ stats.lastFailAt ? relative(stats.lastFailAt) : '没有失败记录' }}</span>
        </div>
      </div>

      <div class="log-trend" v-if="stats.daily && stats.daily.length">
        <div class="log-trend-head">
          <span>近 7 天</span>
          <span class="log-legend"><i class="ok" />成功<i class="bad" />失败</span>
        </div>
        <div class="log-trend-body">
          <div v-for="d in stats.daily" :key="d.date" class="log-trend-col" :title="`${d.date}：成功 ${d.success} 次，失败 ${d.failed} 次`">
            <div class="log-bars">
              <i class="bar ok" :style="{ height: barHeight(d.success) }" />
              <i class="bar bad" :style="{ height: barHeight(d.failed) }" />
            </div>
            <span>{{ Number(d.date.slice(8)) }}</span>
          </div>
        </div>
      </div>
    </div>

    <!-- 筛选 -->
    <div class="log-toolbar">
      <div class="log-filter">
        <button v-for="r in RESULTS" :key="r.key" class="share-filter-chip" :class="{ active: result === r.key }"
                @click="result = r.key">{{ r.label }}</button>
      </div>
      <div class="log-range">
        <button v-for="r in RANGES" :key="r.key" :class="{ active: range === r.key }" @click="range = r.key">{{ r.label }}</button>
      </div>
      <div class="log-tools">
        <div class="search-box log-search">
          <Icon name="search" :size="15" />
          <input v-model="keyword" aria-label="搜索 IP、地点、浏览器" placeholder="搜 IP / 地点 / 浏览器…">
          <button v-if="keyword" class="search-clear" aria-label="清空" @click="keyword = ''"><Icon name="close" :size="12" /></button>
        </div>
        <button class="icon-btn" title="刷新" @click="refresh"><Icon name="refresh" :size="17" /></button>
        <button class="btn btn-sm log-clear-btn" title="清理 30 天前的记录" @click="askClear('old')">清理</button>
      </div>
    </div>

    <div v-if="loading && !rows.length" class="loading-state" style="padding:60px"><div class="spinner" /></div>
    <div v-else-if="error" class="empty-state">
      <Icon name="info" :size="30" />
      <p>{{ error }}</p>
      <button class="btn btn-sm" @click="loadAll">重试</button>
    </div>
    <div v-else-if="!rows.length" class="empty-state log-empty">
      <div class="empty-art"><Icon name="clock" :size="34" /></div>
      <strong>{{ keyword || result !== 'all' || range !== 'all' ? '没有符合筛选条件的记录' : '暂无登录记录' }}</strong>
      <p>{{ keyword || result !== 'all' || range !== 'all' ? '尝试调整关键词或筛选条件。' : '首次登录成功后，这里将记录时间、IP、登录地点与浏览器信息。' }}</p>
    </div>

    <div v-else class="log-table">
      <div class="log-tr log-th">
        <span class="log-col-time">登录时间</span>
        <span class="log-col-result">结果</span>
        <span class="log-col-user">账号</span>
        <span class="log-col-ip">IP 地址</span>
        <span class="log-col-loc">登录地点</span>
        <span class="log-col-client">客户端</span>
        <span class="log-col-ops" />
      </div>

      <div v-for="row in rows" :key="row.id" class="log-tr" :class="`is-${row.result}`">
        <div class="log-col-time">
          <span class="log-time-main">{{ when(row.createdAt).main }}</span>
          <span class="log-time-sub">{{ when(row.createdAt).sub }}</span>
        </div>
        <div class="log-col-result">
          <span class="chip" :class="resultMeta(row.result).cls">{{ resultMeta(row.result).label }}</span>
        </div>
        <div class="log-col-user">
          <span class="log-user" :title="row.username || '未提供用户名'">{{ row.username || '—' }}</span>
        </div>
        <div class="log-col-ip">
          <code>{{ row.ip }}</code>
        </div>
        <div class="log-col-loc">
          <span :class="{ 'log-loc-unknown': !row.location }">{{ row.location || '未知' }}</span>
        </div>
        <div class="log-col-client" :title="row.ua || ''">
          <span class="log-browser">{{ clientLine(row).browser }}</span>
          <span class="log-client-meta">{{ clientLine(row).meta }}</span>
        </div>
        <div class="log-col-ops">
          <button class="share-icon-mini" title="复制 IP" @click="copyIp(row.ip)"><Icon name="copy" :size="14" /></button>
        </div>
      </div>
    </div>

    <div v-if="rows.length" class="log-pager">
      <span>共 {{ total }} 条 · 第 {{ page }} / {{ pages }} 页</span>
      <div class="log-pager-btns">
        <button class="btn btn-sm" :disabled="page <= 1" @click="goto(page - 1)"><Icon name="chevronLeft" :size="15" />上一页</button>
        <button class="btn btn-sm" :disabled="page >= pages" @click="goto(page + 1)">下一页<Icon name="chevronRight" :size="15" /></button>
      </div>
      <button class="log-danger-link" @click="askClear('all')">清空全部</button>
    </div>

    <p class="log-tip">
      <Icon name="info" :size="13" />
      <span>日志保留最近 180 天，超期自动清理；地点对公网 IP 解析，内网访问显示「本机 / 局域网」。记录只包含时间、IP、客户端与结果，不含密码与令牌。</span>
    </p>

    <ConfirmDialog :open="confirmCfg.open" :title="confirmCfg.mode === 'all' ? '清空登录日志' : '清理旧记录'"
      :message="confirmCfg.message" :confirm-text="confirmCfg.mode === 'all' ? '全部清空' : '清理'"
      danger :busy="confirmCfg.busy" @confirm="doClear" @close="confirmCfg.open = false" />
  </div>
</template>
