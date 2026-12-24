<script setup>
import { ref, reactive, computed, onMounted, onUnmounted, watch, nextTick } from 'vue'
import ChatWindow from './components/ChatWindow.vue'
import NotepadDialog from './components/NotepadDialog.vue'
import Icon from './components/Icon.vue'
import LoginView from './components/LoginView.vue'
import FileExplorer from './components/FileExplorer.vue'
import GalleryView from './components/GalleryView.vue'
import UploadPanel from './components/UploadPanel.vue'
import PreviewDrawer from './components/PreviewDrawer.vue'
import Lightbox from './components/Lightbox.vue'
import PromptDialog from './components/PromptDialog.vue'
import ConfirmDialog from './components/ConfirmDialog.vue'
import PropertiesDialog from './components/PropertiesDialog.vue'
import ShareDialog from './components/ShareDialog.vue'
import DownloadLinkDialog from './components/DownloadLinkDialog.vue'
import DirectoryPicker from './components/DirectoryPicker.vue'
import SettingsDialog from './components/SettingsDialog.vue'
import SearchPanel from './components/SearchPanel.vue'
import TrashView from './components/TrashView.vue'
import ShareRecordsView from './components/ShareRecordsView.vue'
import CollectView from './components/CollectView.vue'
import LoginLogsView from './components/LoginLogsView.vue'
import ToastHost from './components/ToastHost.vue'
import { bootstrapSession, login as apiLogin, logout as apiLogout, setAuthLostHandler, openEventStream } from './api/client.js'
import { filesApi, siteApi, authApi, downloadPaths, downloadSingle, downloadLinksApi } from './api/index.js'
import { useSelection } from './composables/useSelection.js'
import { useUploads } from './composables/useUploads.js'
import { toast, friendlyError } from './composables/useToast.js'
import { extractFiles, formatBytes, sortEntries } from './utils/fileEntries.js'
import { copyText } from './utils/clipboard.js'

/*
 * App.vue —— 管理端单页应用的总编排组件（SPA 顶层）。
 * 它不渲染具体业务细节，而是把下列状态与能力「接线」起来：
 *   • 登录会话：bootstrapSession 续期、401 失活回调、登录/登出
 *   • 站点配置实时推送：SSE(/api/config/stream) 为主、15s 轮询兜底，支持热改主题/挂载/配置
 *   • 目录状态：当前路径、条目列表、排序、筛选、画廊、配额、挂载点
 *   • 选择模型：复用 useSelection，桌面框选 / 触摸长按 / 键盘导航
 *   • 上传：useUploads 并发队列，拖拽 / 粘贴 / 选择文件_folder 统一汇入 enqueue
 *   • 预览 / 灯箱 / 各类对话框：用 reactive 配置对象驱动 Prompt/Confirm/Properties/Share/Picker
 *   • 动作分发：actionMap + runAction 让菜单、操作坞、底部导航、右键共用一套动作
 * 所有具体 UI 拆到 components/*，所有数据请求走 api/*，本文件只负责状态与编排。
 */

/* ---------------- 会话与站点配置 ---------------- */
const booting = ref(true)
const authed = ref(false)
const chatOpen = ref(false)
const chatFile = ref(null)
const unreadChats = ref(0)
function openChat(item = null) {
  closeMenus()
  chatFile.value = item
  chatOpen.value = true
}
const notepadOpen = ref(false)
function openNotepad() {
  closeMenus()
  notepadOpen.value = true
}
const currentUser = ref('')
const theme = ref(document.documentElement.dataset.theme || 'light')
const site = ref({ upload: {}, gallery: {}, security: {}, share: {}, storage: { mounts: [] } })
let sseController = null

function toggleTheme() {
  theme.value = theme.value === 'dark' ? 'light' : 'dark'
  document.documentElement.dataset.theme = theme.value
  localStorage.setItem('cd-theme', theme.value)
}

async function loadSite() {
  site.value = await siteApi.site()
  return site.value
}

function startConfigStream() {
  sseController?.abort()
  sseController = new AbortController()
  openEventStream('/api/config/stream', {
    signal: sseController.signal,
    onEvent: (event, data) => {
      if (event === 'config') site.value = data
    }
  }).catch(() => { /* 离线时保留已加载的配置 */ })
}

/* ---------------- 设备与界面状态 ---------------- */
const ui = reactive({
  sidebarOpen: false, globalSearch: false, moreOpen: false, userOpen: false, createOpen: false,
  multiSelect: false, anchor: { x: 0, y: 0 },
  context: { open: false, x: 0, y: 0, item: null }
})
const isCompact = ref(false)   // < 1200px：侧栏变抽屉
const isPhone = ref(false)     // < 768px：底部导航
const isCoarse = ref(false)    // 触摸设备
const touchMode = computed(() => isCoarse.value || isPhone.value)
const menusVisible = computed(() => ui.moreOpen || ui.userOpen || ui.createOpen || ui.context.open)
let mqCompact, mqPhone, mqCoarse

function closeMenus() {
  ui.moreOpen = false; ui.userOpen = false; ui.createOpen = false
  ui.context.open = false; ui.context.item = null
  ui.sidebarOpen = false; ui.globalSearch = false
}
function anchorFrom(event, width = 232) {
  const r = event.currentTarget.getBoundingClientRect()
  ui.anchor = {
    x: Math.max(8, Math.min(r.right - width, window.innerWidth - width - 8)),
    y: Math.min(r.bottom + 8, window.innerHeight - 180)
  }
}
function togglePop(kind, event) {
  const wasOpen = ui[kind]
  ui.moreOpen = false; ui.userOpen = false; ui.createOpen = false; ui.context.open = false
  if (wasOpen) { ui[kind] = false; return }
  anchorFrom(event)
  ui[kind] = true
}
function onDocKey(e) {
  if (e.key === 'F5' && !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey) {
    if (e.defaultPrevented || !authed.value) return
    e.preventDefault()
    if (!e.repeat) runAction('refresh')
    return
  }
  // Ctrl/Cmd + K：全局搜索。输入框内同样生效，因为浏览器默认的 Ctrl+K 会跳到地址栏
  if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'k') {
    if (!authed.value) return
    e.preventDefault()
    if (page.value === 'settings') settingsRef.value?.focusSearch()
    else openSearch()
    return
  }
  if (e.key === 'Escape' && menusVisible.value) closeMenus()
}
function syncViewport() {
  isCompact.value = mqCompact.matches
  isPhone.value = mqPhone.matches
  isCoarse.value = mqCoarse.matches
  if (!isCompact.value) ui.sidebarOpen = false
}

/* ---------------- 页面（文件 / 分享记录 / 文件收集 / 登录日志） ---------------- */
const page = ref('files')
const pageTitle = computed(() => ({ trash: '回收站', shares: '分享记录', collects: '文件收集', logs: '登录日志', settings: '站点设置' }[page.value] || ''))
const sharesRef = ref(null)
const trashRef = ref(null)
function openTrash() {
  page.value = 'trash'
  closeMenus()
  ui.sidebarOpen = false
  trashRef.value?.load()
}
const collectsRef = ref(null)
const logsRef = ref(null)
function openShareRecords() {
  page.value = 'shares'
  closeMenus()
  ui.sidebarOpen = false
  sharesRef.value?.load?.()
}
function openCollects() {
  page.value = 'collects'
  closeMenus()
  ui.sidebarOpen = false
  collectsRef.value?.load?.()
}
function openLoginLogs() {
  page.value = 'logs'
  closeMenus()
  ui.sidebarOpen = false
  logsRef.value?.load?.()
}
function showFiles() { page.value = 'files' }

/* ---------------- 目录状态 ---------------- */
const SORT_PREF_KEY = 'cd-sort'
function readSortPref() {
  try {
    const raw = JSON.parse(localStorage.getItem(SORT_PREF_KEY) || '{}')
    const key = ['name', 'size', 'mtime'].includes(raw.key) ? raw.key : 'name'
    return { key, dir: raw.dir === 'desc' ? 'desc' : 'asc' }
  } catch { return { key: 'name', dir: 'asc' } }
}
const sortPref = readSortPref()
/**
 * 视图偏好：默认列表。
 * 列表一屏能看到更多条目、文件名与时间对齐更好扫读，是网盘最常见的默认；
 * 网格更像资源管理器缩略图，适合看图多的人，所以用户手动切换后要记住这次选择。
 */
const VIEW_PREF_KEY = 'cd-view'
function readViewPref() {
  try {
    const v = localStorage.getItem(VIEW_PREF_KEY)
    return v === 'grid' || v === 'list' ? v : 'list'
  } catch { return 'list' }
}
const state = reactive({
  path: '/', entries: [], loading: false, error: '',
  quota: [], mounts: [], showHidden: false, view: readViewPref(), gallery: false, search: '',
  sortKey: sortPref.key, sortDir: sortPref.dir
})
const containerRef = ref(null)
const filteredItems = computed(() => {
  const q = state.search.trim().toLowerCase()
  const rows = q ? state.entries.filter(e => e.name.toLowerCase().includes(q)) : state.entries
  return sortEntries(rows, state.sortKey, state.sortDir)
})
const imageItems = computed(() => filteredItems.value.filter(e => e.kind === 'image'))
const displayItems = computed(() => state.gallery ? imageItems.value : filteredItems.value)
const crumbs = computed(() => {
  // 挂载点直接用它的展示名（本地存储 / 各云存储），别把 /oss、/kodo 这种路径暴露成目录名
  const mountNames = Object.fromEntries((state.mounts || []).map(m => [m.path, m.name]))
  const parts = state.path.split('/').filter(Boolean)
  const out = [{ name: '根目录', path: '/' }]
  let cur = ''
  for (const p of parts) { cur += '/' + p; out.push({ name: mountNames[cur] || p, path: cur }) }
  return out
})
const currentName = computed(() => crumbs.value[crumbs.value.length - 1]?.name || '根目录')
const parentPath = computed(() => crumbs.value.length > 1 ? crumbs.value[crumbs.value.length - 2].path : '/')
const viewTitle = computed(() => state.gallery ? '图片画廊' : (currentName.value === '根目录' ? '全部文件' : currentName.value))
const selectedItem = computed(() => {
  const paths = selectedPaths.value
  return paths.length === 1 ? state.entries.find(e => e.path === paths[0]) : null
})
const totalUsed = computed(() => {
  const q = state.quota.find(x => x.total)
  return q ? `${formatBytes(q.used)} / ${formatBytes(q.total)}` : '—'
})
const quotaPercent = computed(() => {
  const q = state.quota.find(x => x.total)
  return q ? Math.min(100, Math.round(q.used / q.total * 100)) : 0
})
const userInitial = computed(() => (currentUser.value || 'U').trim().charAt(0).toUpperCase())

const selection = useSelection({ getItems: () => displayItems.value, containerRef })
const { selectedPaths, selectedCount, startBox, clear: clearSelection } = selection
const box = selection.box
watch(selectedCount, count => {
  if (!count) ui.multiSelect = false
  else if (count > 1) ui.multiSelect = true
}, { flush: 'sync' })
const boxStyle = computed(() => ({
  left: `${box.left}px`, top: `${box.top}px`, width: `${box.width}px`, height: `${box.height}px`
}))

const passwordState = reactive({ open: false, path: '', target: '', value: '', busy: false, error: '' })

let dirRequest = 0
async function loadDir(path = state.path, { background = false, fresh = false } = {}) {
  const request = ++dirRequest
  if (!background) state.loading = true
  state.error = ''
  try {
    const data = await filesApi.list(path, state.showHidden, fresh)
    if (request !== dirRequest) return
    const sameDir = state.path === data.path
    state.path = data.path
    state.entries = data.entries
    state.quota = data.quota || []
    state.mounts = data.mounts || []
    if (sameDir && selectedCount.value) {
      const visible = new Set(displayItems.value.map(item => item.path))
      selection.setSelection(selectedPaths.value.filter(path => visible.has(path)))
      selection.resetAnchor()
    } else clearSelection()
    return data.entries
  } catch (err) {
    if (request !== dirRequest || background) return
    if (err.code === 'FOLDER_LOCKED') {
      passwordState.path = err.details?.path || path
      passwordState.target = path
      passwordState.value = ''
      passwordState.error = ''
      passwordState.open = true
    } else {
      state.error = friendlyError(err)
      toast.error(state.error)
    }
  } finally { if (request === dirRequest) state.loading = false }
}

function go(path) {
  closeMenus()
  page.value = 'files'
  if (path !== state.path) loadDir(path)
}
function goUp() { if (state.path !== '/') go(parentPath.value) }
const refreshLabel = computed(() => '刷新' + (pageTitle.value || '目录') + ' (F5)')
function refresh() {
  if (page.value === 'trash') return trashRef.value?.load()
  if (page.value === 'collects') return collectsRef.value?.load()
  if (page.value === 'settings') return leaveSettings(() => {
    settingsGroup.value = settingsRef.value?.activeGroup || ''
    settingsKey.value++
  })
  if (page.value === 'shares') { sharesRef.value?.load?.(); return }
  if (page.value === 'logs') { logsRef.value?.load?.(); return }
  loadDir(state.path, { fresh: true })
}

/* ---------------- 全局搜索 ---------------- */
const searchSeed = ref('')
function openSearch(seed = '') {
  searchSeed.value = typeof seed === 'string' ? seed : ''
  ui.moreOpen = false; ui.userOpen = false; ui.createOpen = false; ui.context.open = false
  ui.sidebarOpen = false
  ui.globalSearch = true
}

/**
 * 打开搜索结果：文件夹直接跳转；文件先切到所在目录再预览，
 * 这样预览抽屉里能左右翻页同目录的其他文件，也符合用户对「打开」的预期。
 */
async function onSearchOpenItem(item) {
  if (item.isDir) { go(item.path); return }
  try {
    if (item.parent !== state.path) await loadDir(item.parent)
    const target = state.entries.find(e => e.path === item.path)
    if (!target) { toast.warn('文件可能已被移动或删除'); return }
    if (target.previewable) openPreview(target)
    else await downloadSingle(target.path)
  } catch (err) { toast.error(friendlyError(err)) }
}

/* ---------------- 上传 ---------------- */
// 合并连续完成的上传。每次只请求一次目录，慢请求期间的新文件留到下一批。
const uploadedPaths = new Map()
let uploadRefreshTimer = null
let refreshingUploads = false
function refreshAfterUpload(path) {
  uploadedPaths.set(path, 0)
  scheduleUploadRefresh(180)
}
function scheduleUploadRefresh(delay) {
  if (uploadRefreshTimer || refreshingUploads || !uploadedPaths.size) return
  uploadRefreshTimer = setTimeout(refreshUploadedFiles, delay)
}
async function refreshUploadedFiles() {
  uploadRefreshTimer = null
  if (!authed.value) { uploadedPaths.clear(); return }
  if (state.loading) return scheduleUploadRefresh(300)
  const dir = state.path
  const prefix = dir === '/' ? '/' : dir + '/'
  const batch = new Map()
  for (const [path, attempt] of uploadedPaths) {
    if (!path.startsWith(prefix)) continue
    const name = path.slice(prefix.length).split('/')[0]
    if (name) batch.set(prefix + name, attempt)
  }
  uploadedPaths.clear()
  if (!batch.size) return
  refreshingUploads = true
  try {
    const entries = await loadDir(dir, { background: true, fresh: true })
    if (state.path !== dir || state.loading) return
    for (const entry of entries || []) batch.delete(entry.path)
    // 对象已通过 HEAD 校验，但云端列表可能稍后才可见，最多再查两次。
    const mount = state.mounts.find(m => m.path !== '/' && (m.path === dir || dir.startsWith(m.path + '/'))) || state.mounts.find(m => m.path === '/')
    if (!entries || (mount && mount.type !== 'local')) {
      for (const [path, attempt] of batch) {
        if (!state.showHidden && path.slice(prefix.length).startsWith('.')) continue
        if (attempt < 2 && !uploadedPaths.has(path)) uploadedPaths.set(path, attempt + 1)
      }
    }
  } finally {
    refreshingUploads = false
    scheduleUploadRefresh(800)
  }
}
const uploads = useUploads({
  getTargetPath: () => state.path,
  getSite: () => site.value,
  onFinished: refreshAfterUpload
})
const uploadTasks = uploads.tasks
const uploadStats = uploads.stats
function setContainer(el) { containerRef.value = el }
const uploadPanelOpen = ref(true)
const fileInput = ref(null)
const dirInput = ref(null)
const dragActive = ref(false)
let dragDepth = 0

async function handleItems(items, targetPath) {
  if (!items.length) return
  const entries = await extractFiles(items)
  if (!entries.length) { toast.warn('未读取到可上传的文件'); return }
  uploadPanelOpen.value = true
  uploads.enqueue(entries, targetPath)
  toast.info(`已加入 ${entries.length} 个上传任务`)
}
function onFileInputChange(e) {
  const files = Array.from(e.target.files || []).map(file => ({ file, relative: file.name }))
  if (files.length) { uploadPanelOpen.value = true; uploads.enqueue(files, state.path) }
  e.target.value = ''
}
function onDirInputChange(e) {
  const entries = Array.from(e.target.files || []).map(file => ({ file, relative: file.webkitRelativePath || file.name }))
  if (entries.length) { uploadPanelOpen.value = true; uploads.enqueue(entries, state.path) }
  e.target.value = ''
}
function hasFiles(e) { return Array.from(e.dataTransfer?.types || []).includes('Files') }
function onDragEnter(e) { if (!authed.value || !hasFiles(e)) return; dragDepth++; dragActive.value = true }
function onDragLeave() { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) dragActive.value = false }
function onDragOver(e) { if (hasFiles(e)) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy' } }
async function onDrop(e) {
  if (!hasFiles(e)) return
  e.preventDefault()
  dragDepth = 0
  dragActive.value = false
  await handleItems(Array.from(e.dataTransfer?.items || []), state.path)
}
async function onDropFolder(path, items) {
  dragActive.value = false
  await handleItems(items, path)
  toast.info(`上传到 ${path}`)
}
function isTypingTarget(t) {
  const tag = t?.tagName?.toLowerCase()
  return tag === 'input' || tag === 'textarea' || tag === 'select' || t?.isContentEditable
}
async function onPaste(e) {
  if (!authed.value || isTypingTarget(e.target)) return
  const items = Array.from(e.clipboardData?.items || [])
  if (!items.some(i => i.kind === 'file')) return
  e.preventDefault()
  await handleItems(items, state.path)
}

/* ---------------- 选择交互（桌面 / 触摸） ---------------- */
let touchOpenAt = 0
function exitSelectMode() {
  clearSelection()
  ui.multiSelect = false
  closeMenus()
}
function handleItemClick(e, item, index) {
  if (touchMode.value && !ui.multiSelect) {
    touchOpenAt = Date.now()
    if (selectedCount.value) clearSelection()
    if (state.gallery) {
      const i = imageItems.value.findIndex(x => x.path === item.path)
      lightbox.index = Math.max(0, i)
      lightbox.open = true
    } else openItem(item)
    return
  }
  selection.onItemClick(e, item, index, ui.multiSelect)
}
function handleItemToggle(item, event = {}) {
  ui.multiSelect = true
  const index = displayItems.value.findIndex(entry => entry.path === item.path)
  selection.onItemClick(event, item, index, true)
}
/**
 * 表头复选框：未全选时一次选满，已全选时再点即取消（与资源管理器一致）。
 * 只作用于当前可见条目（搜索过滤后），否则搜出 3 条时点全选会把整个目录都选上。
 */
function handleSelectAll() {
  const items = displayItems.value
  if (!items.length) return
  if (items.every(it => selection.isSelected(it.path))) {
    clearSelection()
    ui.multiSelect = false
    return
  }
  selection.setSelection(items.map(it => it.path))
  ui.multiSelect = true
}
function toggleSort(key) {
  if (state.sortKey === key) {
    state.sortDir = state.sortDir === 'asc' ? 'desc' : 'asc'
  } else {
    state.sortKey = key
    // 名称沿用资源管理器的升序习惯；大小与时间先看「最大 / 最新」更实用
    state.sortDir = key === 'name' ? 'asc' : 'desc'
  }
  localStorage.setItem(SORT_PREF_KEY, JSON.stringify({ key: state.sortKey, dir: state.sortDir }))
  selection.resetAnchor()
}
function handleLongPress(item) {
  ui.multiSelect = true
  if (!selection.isSelected(item.path)) handleItemToggle(item)
}
/* 右键菜单按真实尺寸定位。
 * 之前用固定的 380px 估算高度：菜单项会随上下文变化（文件 12 项、文件夹少两项、
 * 禁用项不占位），估算必然有算错的时候——点在列表下方时菜单底部会超出视口被截断。
 * 现在先按点击位置渲染，量出实际宽高再夹回来，放不下就往上/往左展开。 */
const contextMenuEl = ref(null)
async function handleContextMenu(e, item) {
  if (selectedPaths.value.length !== 1 || !selectedPaths.value.includes(item.path)) {
    selection.setSelection([item.path])
  }
  ui.moreOpen = false; ui.userOpen = false; ui.createOpen = false
  ui.context = { open: true, item, x: Math.max(8, e.clientX), y: Math.max(8, e.clientY) }
  await nextTick()
  const el = contextMenuEl.value
  if (!el) return
  const pad = 8
  const maxX = window.innerWidth - el.offsetWidth - pad
  const maxY = window.innerHeight - el.offsetHeight - pad
  ui.context.x = Math.min(Math.max(pad, e.clientX), Math.max(pad, maxX))
  ui.context.y = Math.min(Math.max(pad, e.clientY), Math.max(pad, maxY))
}

/* ---------------- 对话框 ---------------- */
const promptCfg = reactive({ open: false, title: '', label: '', value: '', placeholder: '', type: 'text', hint: '', icon: 'edit', confirmText: '确定', busy: false, error: '', wide: false, onSubmit: null })
function openPrompt(cfg) {
  Object.assign(promptCfg, {
    open: true, title: '', label: '', value: '', placeholder: '', type: 'text', hint: '',
    icon: 'edit', confirmText: '确定', busy: false, error: '', wide: false, onSubmit: null, ...cfg
  })
}
async function submitPrompt(value) {
  promptCfg.busy = true
  promptCfg.error = ''
  try {
    await promptCfg.onSubmit?.(value)
    promptCfg.open = false
    await loadDir(state.path)
  } catch (err) { promptCfg.error = friendlyError(err) }
  finally { promptCfg.busy = false }
}

const confirmCfg = reactive({ open: false, title: '', message: '', items: [], confirmText: '确认', danger: false, busy: false, onConfirm: null })
async function submitConfirm() {
  confirmCfg.busy = true
  try { await confirmCfg.onConfirm?.(); confirmCfg.open = false }
  catch (err) { toast.error(friendlyError(err)) }
  finally { confirmCfg.busy = false }
}

async function submitPassword(pwd) {
  passwordState.busy = true
  passwordState.error = ''
  try {
    const r = await authApi.unlockFolder(passwordState.path, pwd, passwordState.target || passwordState.path)
    if (r.nextLocked) {
      passwordState.path = r.nextLocked
      passwordState.value = ''
      passwordState.error = '该目录还有下一级加密，请继续输入密码'
      return
    }
    passwordState.open = false
    toast.success('解锁成功')
    await loadDir(passwordState.target || state.path)
  } catch (err) { passwordState.error = friendlyError(err) }
  finally { passwordState.busy = false }
}

const propertiesCfg = reactive({ open: false, data: null })
const shareCfg = reactive({ open: false, item: null })
const downloadLinkCfg = reactive({ open: false, item: null, initial: null })
/**
 * 本次会话里「一键复制下载链接」生成过的地址。
 * 库里只存 token 哈希，事后无法还原 URL；缓存一份让重复点击不会不断新建链接，
 * 也让随后打开「获取下载链接」能直接看到刚才复制的那条。
 */
const linkCache = new Map()
const pickerCfg = reactive({ open: false, mode: 'move', paths: [], busy: false })
const settingsRef = ref(null)
const settingsKey = ref(0)
const settingsGroup = ref('')
function leaveSettings(next) {
  closeMenus()
  if (settingsRef.value?.saving) return
  if (!settingsRef.value?.hasDraft) return next()
  Object.assign(confirmCfg, {
    open: true, title: '有未保存的设置', message: '继续操作会放弃当前修改。取消后可继续编辑。',
    items: [], confirmText: '放弃修改并继续', danger: true, onConfirm: next
  })
}
function openSettings(group = '') {
  if (page.value === 'settings' && !group) return
  leaveSettings(() => {
    settingsGroup.value = group
    settingsKey.value++
    page.value = 'settings'
  })
}

/** 网页配置保存/重置/移除后，服务端已热更新，立即刷新站点配置与当前目录。 */
async function onOssChanged() {
  try { await Promise.all([loadSite(), loadDir(state.path)]) }
  catch (err) { toast.error(friendlyError(err)) }
}

/* ---------------- 预览 / 灯箱 ---------------- */
const preview = reactive({ open: false, item: null, index: 0 })
const previewItems = computed(() => state.entries.filter(e => !e.isDir && e.previewable))
function openPreview(item) {
  const list = previewItems.value
  preview.index = Math.max(0, list.findIndex(e => e.path === item.path))
  preview.item = item
  preview.open = true
}
function navigatePreview(delta) {
  const list = previewItems.value
  if (!list.length) return
  preview.index = (preview.index + delta + list.length) % list.length
  preview.item = list[preview.index]
}
const lightbox = reactive({ open: false, index: 0 })

function openItem(item) {
  if (item.isDir) go(item.path)
  else if (item.previewable) openPreview(item)
  else downloadSingle(item.path).catch(e => toast.error(friendlyError(e)))
}
/** 触摸端单击即打开，抑制浏览器补发的 dblclick 造成重复打开。 */
function onItemDblClick(item) {
  if (touchMode.value && Date.now() - touchOpenAt < 600) return
  openItem(item)
}
function onGalleryOpen(index) { lightbox.index = index; lightbox.open = true }

/* ---------------- 工具栏动作 ---------------- */
function createFolder() {
  openPrompt({
    title: '新建文件夹', label: '文件夹名称', placeholder: '例如：项目资料', icon: 'folderPlus', confirmText: '创建',
    hint: '名称不能包含 \\ / : * ? " < > | 等字符',
    onSubmit: async name => { await filesApi.mkdir(state.path, name); toast.success('文件夹已创建') }
  })
}
function renameSelected() {
  const item = selectedItem.value
  if (!item) return
  openPrompt({
    title: '重命名', label: '新名称', value: item.name, icon: 'edit', confirmText: '保存',
    onSubmit: async name => { await filesApi.rename(item.path, name); toast.success('已重命名') }
  })
}
function deleteBlockMessage(blocked) {
  const b = blocked[0] || {}
  const extra = blocked.length > 1 ? `（另有 ${blocked.length - 1} 项未通过检查）` : ''
  if (b.reason === 'ROOT') return `根目录不能删除${extra}`
  if (b.reason === 'MOUNT_POINT') return `「${b.name}」是存储挂载目录，不能删除，请在系统设置中移除${extra}`
  if (b.reason === 'NOT_FOUND') return `「${b.name}」不存在或已被删除${extra}`
  if (b.reason === 'NOT_EMPTY') return `文件夹「${b.name}」内还有 ${b.count} 个文件或子文件夹，请先清空后再删除${extra}`
  return `「${b.name}」无法删除${extra}`
}
async function confirmDelete() {
  const paths = [...selectedPaths.value]
  if (!paths.length) return
  // 预检只拦根目录 / 挂载点 / 已不存在；非空文件夹会返回 recursive 清单，
  // 由确认框说明「连带删除多少内容」，而不是拒绝删除让用户逐层清空。
  let check
  try { check = await filesApi.checkDelete(paths) }
  catch (err) { toast.error(friendlyError(err)); return }
  if (!check.canDelete) { toast.warn(deleteBlockMessage(check.blocked || []), 6000); return }
  const recursive = check.recursive || []
  const childCount = recursive.reduce((sum, r) => sum + (r.count || 0), 0)
  confirmCfg.open = true
  const permanent = check.permanent || []
  const mixed = permanent.length && permanent.length < paths.length
  const action = mixed ? '删除' : permanent.length ? '永久删除' : '移入回收站'
  confirmCfg.title = action
  confirmCfg.message = recursive.length
    ? `即将删除 ${paths.length} 个项目，其中 ${recursive.length} 个文件夹不为空（共 ${childCount} 项直接子内容），内部文件与子文件夹会一并删除。`
    : `即将删除 ${paths.length} 个项目。`
  confirmCfg.message += mixed ? '标注永久删除的项目无法恢复，其余项目移入回收站。' : permanent.length ? '该存储已关闭回收站，删除后无法恢复。' : '可从回收站恢复。'
  confirmCfg.message += '相关分享和本站下载链接将失效。'
  confirmCfg.items = paths.map(p => mixed && permanent.includes(p) ? '【永久删除】' + p : p)
  confirmCfg.confirmText = action
  confirmCfg.danger = permanent.length > 0
  confirmCfg.onConfirm = async () => {
    try {
      await filesApi.remove(paths, permanent)
      toast.success(`已${action} ${paths.length} 个项目`)
    } finally {
      for (const key of linkCache.keys()) {
        if (paths.some(p => key === p || key.startsWith(p + '/'))) linkCache.delete(key)
      }
      await loadDir(state.path)
    }
  }
}
async function downloadSelected() {
  const paths = [...selectedPaths.value]
  if (!paths.length) return
  try {
    if (paths.length === 1) {
      const item = state.entries.find(e => e.path === paths[0])
      if (item && !item.isDir) { await downloadSingle(paths[0]); toast.success('下载已开始'); return }
    }
    const name = await downloadPaths(paths)
    toast.success(`打包下载已开始：${name}`)
  } catch (err) { toast.error(friendlyError(err)) }
}
function openPicker(mode) {
  pickerCfg.mode = mode
  pickerCfg.paths = [...selectedPaths.value]
  pickerCfg.open = true
}
async function onPickerConfirm(target) {
  pickerCfg.busy = true
  try {
    if (pickerCfg.mode === 'move') await filesApi.move(pickerCfg.paths, target)
    else await filesApi.copy(pickerCfg.paths, target)
    toast.success(pickerCfg.mode === 'move' ? '移动完成' : '复制完成')
    pickerCfg.open = false
    await loadDir(state.path)
  } catch (err) { toast.error(friendlyError(err)) }
  finally { pickerCfg.busy = false }
}
async function showProperties() {
  const item = selectedItem.value
  if (!item) return
  try { propertiesCfg.data = await filesApi.properties(item.path); propertiesCfg.open = true }
  catch (err) { toast.error(friendlyError(err)) }
}
function showShare() {
  const item = selectedItem.value
  if (!item) { toast.warn('请选择要分享的文件或文件夹'); return }
  shareCfg.item = item
  shareCfg.open = true
}
/** 免登录下载链接只对单个文件开放：目录要先打包，或改用「分享链接」。 */
function cachedDownloadLink(path) {
  const link = linkCache.get(path)
  if (link?.expiresAt && link.expiresAt <= Date.now()) linkCache.delete(path)
  return linkCache.get(path)
}
function showDownloadLink() {
  const item = selectedItem.value
  if (!item) { toast.warn('请选择一个文件'); return }
  if (item.isDir) { toast.warn('请选择一个文件；文件夹请用「分享链接」或先打包'); return }
  downloadLinkCfg.item = item
  downloadLinkCfg.initial = cachedDownloadLink(item.path) || null
  downloadLinkCfg.open = true
}

/** 对话框里新签发 / 撤销链接后，同步一键复制用的缓存。 */
function onLinkGenerated(result) {
  const path = downloadLinkCfg.item?.path
  if (!path) return
  if (result) linkCache.set(result.path || path, result)
  else linkCache.delete(path)
}

/**
 * 右键「复制下载链接」：不弹窗、一步拿到地址。
 * 默认有效期 7 天；同一文件重复点击复用刚生成的那条，不会越点越多。
 */
async function quickCopyDownloadLink() {
  const item = selectedItem.value
  if (!item || item.isDir) { toast.warn('请选择一个文件；文件夹请用「分享链接」'); return }
  try {
    let r = cachedDownloadLink(item.path)
    if (!r) {
      r = await downloadLinksApi.create(item.path, 604800)
      linkCache.set(item.path, r)
    }
    if (await copyText(r.url)) {
      toast.success('下载链接已复制，无需登录即可下载')
    } else {
      showDownloadLink()
      toast.warn('浏览器不允许自动复制，请在对话框里手动复制')
    }
  } catch (err) { toast.error(friendlyError(err)) }
}
const copyingCdn = ref(false)
async function quickCopyCdnLink() {
  const item = selectedItem.value
  if (!item || item.isDir || copyingCdn.value) return
  copyingCdn.value = true
  try {
    const link = await downloadLinksApi.cdn(item.path, 604800)
    if (!link.available || !link.url) {
      toast.warn(link.reason || '该文件暂不支持 CDN 直链')
      return
    }
    if (await copyText(link.url)) toast.success('CDN 直链已复制')
    else openPrompt({ title: '请手动复制 CDN 直链', label: item.name, value: link.url, confirmText: '完成' })
  } catch (err) { toast.error(friendlyError(err)) }
  finally { copyingCdn.value = false }
}
function encryptFolder() {
  const item = selectedItem.value
  if (!item?.isDir) { toast.warn('请选择一个文件夹'); return }
  if (item.locked) {
    openPrompt({
      title: '取消加密', label: '请输入原密码', type: 'password', icon: 'unlock', confirmText: '取消加密',
      onSubmit: async pwd => { await authApi.decryptFolder(item.path, pwd); toast.success('已取消加密') }
    })
  } else {
    openPrompt({
      title: '加密文件夹', label: '设置访问密码（至少 4 位）', type: 'password', icon: 'lock', confirmText: '加密',
      hint: '加密后该文件夹及所有子内容都需要密码才能访问，直链同样受限。',
      onSubmit: async pwd => { await authApi.encryptFolder(item.path, pwd); toast.success('文件夹已加密') }
    })
  }
}
async function toggleHidden(hidden) {
  const paths = [...selectedPaths.value]
  if (!paths.length) return
  try { await filesApi.hide(paths, hidden); toast.success(hidden ? '已设为隐藏' : '已取消隐藏'); await loadDir(state.path) }
  catch (err) { toast.error(friendlyError(err)) }
}
function setView(view) {
  page.value = 'files'
  state.gallery = view === 'gallery'
  if (view !== 'gallery') {
    state.view = view
    try { localStorage.setItem(VIEW_PREF_KEY, view) } catch { /* 隐私模式下写不了，忽略即可 */ }
  }
  clearSelection()
  ui.multiSelect = false
  closeMenus()
}
async function toggleShowHidden() {
  state.showHidden = !state.showHidden
  await loadDir(state.path)
}

/* ---------------- 动作分发（菜单 / 操作坞 / 底部导航共用） ---------------- */
const actionMap = {
  open: null, // 单独处理：需要右键上下文中的 item
  download: downloadSelected,
  rename: renameSelected,
  move: () => openPicker('move'),
  copy: () => openPicker('copy'),
  preview: () => { const it = selectedItem.value; if (it?.previewable) openPreview(it) },
  share: showShare,
  quickLink: quickCopyDownloadLink,
  quickCdn: quickCopyCdnLink,
  downloadLink: showDownloadLink,
  properties: showProperties,
  encrypt: encryptFolder,
  hide: () => toggleHidden(true),
  unhide: () => toggleHidden(false),
  delete: confirmDelete,
  clear: exitSelectMode,
  createFolder,
  uploadFile: () => fileInput.value?.click(),
  uploadDir: () => dirInput.value?.click(),
  settings: () => openSettings(),
  password: () => openSettings('account'),
  hidden: toggleShowHidden,
  theme: toggleTheme,
  logout: () => handleLogout(),
  refresh,
  grid: () => setView('grid'),
  list: () => setView('list'),
  gallery: () => setView('gallery'),
  files: () => { showFiles(); setView(state.view === 'list' ? 'list' : 'grid') }
}
function runAction(key) {
  const ctxItem = ui.context.item
  closeMenus()
  if (key === 'chat') return openChat(ctxItem || selectedItem.value)
  if (key === 'open') { if (ctxItem) openItem(ctxItem); return }
  if (['logout', 'files', 'gallery', 'list', 'grid'].includes(key)) return leaveSettings(actionMap[key])
  actionMap[key]?.()
}

const selectionActions = computed(() => {
  const n = selectedCount.value
  const one = n === 1
  const item = selectedItem.value
  return [
    { key: 'download', label: '下载', icon: 'download', disabled: !n },
    { key: 'quickLink', label: '获取本站链接', icon: 'link', disabled: !one || !!item?.isDir },
    { key: 'quickCdn', label: '获取CDN直链', icon: 'cloud', disabled: !one || !!item?.isDir || item?.backend === 'local' || copyingCdn.value },
    { key: 'rename', label: '重命名', icon: 'edit', disabled: !one },
    { key: 'move', label: '移动', icon: 'move', disabled: !n },
    { key: 'copy', label: '复制', icon: 'copy', disabled: !n },
    { key: 'preview', label: '预览', icon: 'eye', disabled: !one || !item?.previewable },
    { key: 'share', label: '分享', icon: 'share', disabled: !one },
    { key: 'properties', label: '属性', icon: 'info', disabled: !one },
    { key: 'encrypt', label: item?.locked ? '解密' : '加密', icon: 'lock', disabled: !one || !item?.isDir },
    // 与右键菜单一致：隐藏只留一个开关项，按当前状态给出对应动作
    item?.hidden
      ? { key: 'unhide', label: '显示', icon: 'eye', disabled: !n }
      : { key: 'hide', label: '隐藏', icon: 'eyeOff', disabled: !n },
    { key: 'delete', label: '删除', icon: 'trash', disabled: !n, danger: true }
  ]
})

const contextActions = computed(() => {
  const n = selectedCount.value
  const one = n === 1
  const item = ui.context.item || selectedItem.value
  // 隐藏状态只有一个开关：同时列出「设为隐藏」「取消隐藏」，选错那个点了没反应，最容易误操作。
  const hidden = !!item?.hidden
  return [
    // 1) 最常用：看内容、拿走文件。右键之后第一眼就要能点到。
    { key: 'open', label: item?.isDir ? '打开文件夹' : '打开 / 预览', icon: item?.isDir ? 'folderOpen' : 'eye', disabled: !one },
    { key: 'download', label: '下载', icon: 'download', disabled: !n },
    { key: 'quickLink', label: '复制下载链接', icon: 'copy', disabled: !one || !!item?.isDir },
    // 2) 整理：改名、挪位置
    { key: 'rename', label: '重命名', icon: 'edit', disabled: !one, sep: true },
    { key: 'move', label: '移动到…', icon: 'move', disabled: !n },
    { key: 'copy', label: '复制到…', icon: 'copy', disabled: !n },
    // 3) 对外分享：分享页 / 带有效期与统计的下载链接
    { key: 'share', label: '生成分享链接', icon: 'share', disabled: !one, sep: true },
    { key: 'chat', label: '发送到聊天', icon: 'chat', disabled: !one || !!item?.isDir },
    { key: 'downloadLink', label: '获取下载链接', icon: 'link', disabled: !one || !!item?.isDir },
    // 4) 属性与安全：低频，集中放一起
    { key: 'encrypt', label: item?.locked ? '取消加密' : '加密文件夹', icon: 'lock', disabled: !one || !item?.isDir, sep: true },
    hidden
      ? { key: 'unhide', label: '取消隐藏', icon: 'eye', disabled: !n }
      : { key: 'hide', label: '设为隐藏', icon: 'eyeOff', disabled: !n },
    { key: 'properties', label: '属性', icon: 'info', disabled: !one },
    // 5) 危险操作单独隔开，放最末
    { key: 'delete', label: '删除', icon: 'trash', disabled: !n, danger: true, sep: true }
  ]
})

/* ---------------- 生命周期 ---------------- */
async function handleLogin({ username, password, captchaId, captchaCode }) {
  const data = await apiLogin(username, password, { id: captchaId, code: captchaCode })
  currentUser.value = data?.user?.name || username
  authed.value = true
  await Promise.all([loadSite(), loadDir('/')])
  startConfigStream()
}
async function handleLogout() {
  await apiLogout()
  authed.value = false
  currentUser.value = ''
  state.entries = []
  sseController?.abort()
}

watch(authed, ok => {
  if (!ok) { notepadOpen.value = false; chatOpen.value = false; chatFile.value = null; unreadChats.value = 0 }
  if (!ok) {
    dirRequest++
    exitSelectMode()
  }
})
watch(() => state.search, () => { clearSelection(); ui.multiSelect = false })

onMounted(async () => {
  mqCompact = window.matchMedia('(max-width: 1199px)')
  mqPhone = window.matchMedia('(max-width: 767px)')
  mqCoarse = window.matchMedia('(pointer: coarse)')
  syncViewport()
  mqCompact.addEventListener('change', syncViewport)
  mqPhone.addEventListener('change', syncViewport)
  mqCoarse.addEventListener('change', syncViewport)
  document.addEventListener('keydown', onDocKey)

  setAuthLostHandler(() => { authed.value = false; currentUser.value = ''; state.entries = [] })
  const ok = await bootstrapSession()
  authed.value = ok
  booting.value = false
  if (ok) {
    try { await loadSite() } catch (err) { toast.error(friendlyError(err)) }
    // 会话由刷新 Cookie 恢复时，从 /me 取回当前登录用户名用于侧边栏展示
    try {
      const me = await authApi.me()
      currentUser.value = me?.user?.name || ''
    } catch { /* 会话恢复失败时保持空，等待重新登录 */ }
    await loadDir('/')
    startConfigStream()
  }
  window.addEventListener('dragenter', onDragEnter)
  window.addEventListener('dragleave', onDragLeave)
  window.addEventListener('dragover', onDragOver)
  window.addEventListener('drop', onDrop)
  document.addEventListener('paste', onPaste)
})
onUnmounted(() => {
  clearTimeout(uploadRefreshTimer)
  uploadedPaths.clear()
  mqCompact?.removeEventListener('change', syncViewport)
  mqPhone?.removeEventListener('change', syncViewport)
  mqCoarse?.removeEventListener('change', syncViewport)
  document.removeEventListener('keydown', onDocKey)
  window.removeEventListener('dragenter', onDragEnter)
  window.removeEventListener('dragleave', onDragLeave)
  window.removeEventListener('dragover', onDragOver)
  window.removeEventListener('drop', onDrop)
  document.removeEventListener('paste', onPaste)
  sseController?.abort()
})
</script>

<template>
  <div v-if="booting" class="loading-state" style="height:100dvh"><div class="spinner" /><span style="margin-top:14px">正在连接服务…</span></div>

  <LoginView v-else-if="!authed" :theme="theme" :on-submit="handleLogin" @toggle-theme="toggleTheme" />

  <div v-else class="app-shell" :class="{ 'select-mode': ui.multiSelect }">
    <!-- 移动端 / 平板抽屉遮罩 -->
    <div v-if="ui.sidebarOpen && isCompact" class="sidebar-scrim" @click="ui.sidebarOpen = false" />

    <!-- 侧边栏 -->
    <aside class="sidebar" :class="{ open: ui.sidebarOpen }">
      <div class="brand">
        <div class="brand-logo"><Icon name="cloud" :size="22" /></div>
        <div style="flex:1;min-width:0">
          <div class="brand-name">CloudDrive</div>
          <div class="brand-sub">属于你的私人云盘</div>
        </div>
        <button v-if="isCompact" class="icon-btn sidebar-close" aria-label="关闭菜单" @click="ui.sidebarOpen = false"><Icon name="close" :size="18" /></button>
      </div>
      <div class="sidebar-scroll">
        <div class="nav-section-title">存储空间</div>
        <button v-for="m in state.mounts" :key="m.path" class="nav-item" :class="{ active: page === 'files' && state.path === m.path }" :title="`${m.path} · ${m.type}`" @click="leaveSettings(() => go(m.path))">
          <Icon :name="m.type === 'local' ? 'drive' : 'cloud'" :size="18" />
          <span class="nav-label">{{ m.name }}</span>
          <span v-if="!m.available" class="chip danger">离线</span>
        </button>

        <button class="nav-item" :class="{ active: page === 'trash' }" @click="leaveSettings(openTrash)">
          <Icon name="trash" :size="18" /><span class="nav-label">回收站</span>
        </button>

        <div class="nav-section-title">分享</div>
        <button class="nav-item" :class="{ active: page === 'shares' }" @click="leaveSettings(openShareRecords)">
          <Icon name="share" :size="18" /><span class="nav-label">分享记录</span>
        </button>
        <button class="nav-item" :class="{ active: page === 'collects' }" @click="leaveSettings(openCollects)">
          <Icon name="inbox" :size="18" /><span class="nav-label">文件收集</span>
        </button>

        <div class="nav-section-title">管理</div>
        <button class="nav-item" :class="{ active: page === 'logs' }" @click="leaveSettings(openLoginLogs)">
          <Icon name="clock" :size="18" /><span class="nav-label">登录日志</span>
        </button>
        <button class="nav-item" :class="{ active: page === 'settings' }" @click="runAction('settings')"><Icon name="settings" :size="18" /><span class="nav-label">站点设置</span></button>
      </div>

      <div class="sidebar-card">
        <div class="sidebar-card-top"><Icon name="drive" :size="15" /><span>存储空间</span><strong>{{ quotaPercent }}%</strong></div>
        <div class="quota-bar"><i :style="{ width: `${quotaPercent}%` }" /></div>
        <span class="quota-text">已用 {{ totalUsed }}</span>
      </div>

      <div class="sidebar-footer">
        <button class="sidebar-user" :title="`当前登录用户：${currentUser}`" @click="togglePop('userOpen', $event)">
          <span class="user-avatar">{{ userInitial }}</span>
          <span class="sidebar-user-meta"><strong>{{ currentUser || '未登录' }}</strong><span>管理员 · 已连接</span></span>
          <Icon name="more" :size="16" />
        </button>
        <button class="nav-item" style="margin-top:6px" @click="runAction('logout')"><Icon name="logout" :size="18" /><span class="nav-label">退出登录</span></button>
      </div>
    </aside>

    <!-- 主区域 -->
    <main class="main-area">
      <header class="topbar">
        <div class="topbar-left">
          <button class="icon-btn menu-btn" aria-label="打开菜单" @click="ui.sidebarOpen = true"><Icon name="menu" :size="20" /></button>
          <div v-if="page !== 'files'" class="share-topbar-title">{{ pageTitle }}</div>
          <div v-else class="breadcrumb">
            <button v-for="(c, i) in crumbs" :key="c.path" class="crumb" :class="{ current: i === crumbs.length - 1 }" :title="c.path" @click="go(c.path)">
              <Icon v-if="i === 0" name="home" :size="15" />{{ c.name }}
              <span v-if="i < crumbs.length - 1" class="crumb-sep"><Icon name="chevronRight" :size="13" /></span>
            </button>
          </div>
          <div v-if="page === 'files'" class="breadcrumb-mobile">
            <button v-if="state.path !== '/'" class="icon-btn back-btn" aria-label="返回上一级" @click="goUp"><Icon name="chevronLeft" :size="20" /></button>
            <div style="min-width:0">
              <div class="crumb-name">{{ currentName }}</div>
              <div class="crumb-path">{{ state.path }}</div>
            </div>
          </div>
        </div>

        <div class="topbar-actions">
          <div v-if="page === 'files'" class="search-box">
            <Icon name="search" :size="16" />
            <input v-model="state.search" aria-label="筛选当前目录" placeholder="筛选当前目录…" />
            <button v-if="state.search" class="search-clear" aria-label="清空" @click="state.search = ''"><Icon name="close" :size="12" /></button>
            <button v-else class="search-kbd" title="搜索全部文件（Ctrl+K）" @click="openSearch()">Ctrl K</button>
          </div>
          <button v-if="page === 'files'" class="icon-btn search-toggle" title="搜索全部文件" @click="openSearch()"><Icon name="search" :size="18" /></button>
          <!-- 浏览方式：统一放在右侧，用图标展示，不再占用左侧菜单 -->
          <div v-if="page === 'files'" class="segmented view-switch" role="group" aria-label="浏览方式">
            <button :class="{ active: !state.gallery && state.view === 'grid' }" title="网格视图" aria-label="网格视图" @click="setView('grid')"><Icon name="grid" :size="17" /></button>
            <button :class="{ active: !state.gallery && state.view === 'list' }" title="列表视图" aria-label="列表视图" @click="setView('list')"><Icon name="list" :size="17" /></button>
            <button :class="{ active: state.gallery }" title="图片画廊" aria-label="图片画廊" @click="setView('gallery')"><Icon name="gallery" :size="17" /></button>
          </div>
          <span v-if="page === 'files'" class="topbar-sep" aria-hidden="true" />
          <button class="icon-btn chat-trigger" title="在线客服" aria-label="在线客服" @click="openChat()">
            <Icon name="chat" :size="19" /><span v-if="unreadChats">{{ unreadChats > 99 ? '99+' : unreadChats }}</span>
          </button>
          <button v-if="!isPhone" class="icon-btn" title="在线记事本" aria-label="在线记事本" @click="openNotepad"><Icon name="edit" :size="18" /></button>
          <button class="icon-btn refresh-btn" :title="refreshLabel" :aria-label="refreshLabel" @click="refresh"><Icon name="refresh" :size="18" /></button>
          <button v-if="page === 'files'" class="icon-btn mobile-only-btn" title="新建 / 上传" @click="togglePop('createOpen', $event)"><Icon name="plus" :size="20" /></button>
          <button class="icon-btn" title="更多操作" @click="togglePop('moreOpen', $event)"><Icon name="more" :size="20" /></button>
          <button class="icon-btn theme-btn" :title="theme === 'dark' ? '浅色模式' : '深色模式'" @click="toggleTheme"><Icon :name="theme === 'dark' ? 'sun' : 'moon'" :size="18" /></button>
          <button class="topbar-avatar" :title="currentUser || '用户菜单'" @click="togglePop('userOpen', $event)">{{ userInitial }}</button>
        </div>
      </header>

      <div v-if="page === 'files'" class="actionbar" :class="{ 'is-selection': selectedCount }">
        <template v-if="selectedCount">
          <div class="selection-group">
            <span class="selection-label">已选 <b>{{ selectedCount }}</b> 项</span>
            <button class="icon-btn selection-exit" title="取消选择（Esc）" @click="exitSelectMode"><Icon name="close" :size="14" /></button>
          </div>
          <div class="actionbar-sep" />
          <div class="actionbar-scroll">
            <button v-for="a in selectionActions" :key="a.key" class="sel-btn" :class="{ danger: a.danger }" :disabled="a.disabled" :title="a.label" @click="runAction(a.key)">
              <Icon :name="a.icon" :size="16" /><span>{{ a.label }}</span>
            </button>
          </div>
        </template>
        <template v-else>
          <div class="actionbar-group">
            <button class="btn btn-primary" @click="createFolder"><Icon name="folderPlus" :size="16" />新建文件夹</button>
            <button class="btn" @click="fileInput?.click()"><Icon name="upload" :size="16" />上传文件</button>
            <button class="btn" @click="dirInput?.click()"><Icon name="folder" :size="16" />上传文件夹</button>
          </div>
          <div class="actionbar-spacer" />
          <button class="icon-btn" :class="{ active: state.showHidden }" :title="state.showHidden ? '隐藏隐藏文件' : '显示隐藏文件'" @click="toggleShowHidden"><Icon :name="state.showHidden ? 'eye' : 'eyeOff'" :size="18" /></button>
        </template>
      </div>

      <div v-if="page === 'files'" class="content-scroll" @mousedown="startBox">
        <div v-if="state.error" class="hint" style="color:var(--danger);margin-bottom:12px">{{ state.error }}</div>
        <div class="content-head">
          <h2 class="content-title">{{ viewTitle }}</h2>
          <span class="content-sub">
            {{ state.gallery ? imageItems.length : filteredItems.length }} 项
            <template v-if="state.search && !filteredItems.length">
              · 当前目录无匹配结果，<button class="inline-link" @click="openSearch(state.search)">在全部位置搜索「{{ state.search }}」</button>
            </template>
            <template v-else-if="state.search"> · 筛选「{{ state.search }}」</template>
            <template v-if="state.gallery"> · 双击查看大图</template>
          </span>
        </div>
        <FileExplorer v-if="!state.gallery"
          :entries="filteredItems" :view="state.view" :selected-paths="selectedPaths"
          :loading="state.loading" :show-hidden="state.showHidden" :select-mode="ui.multiSelect"
          :filtered="!!state.search.trim()"
          :sort-key="state.sortKey" :sort-dir="state.sortDir"
          @container="setContainer"
          @sort="toggleSort"
          @item-click="handleItemClick" @item-dblclick="onItemDblClick"
          @item-toggle="handleItemToggle" @item-longpress="handleLongPress"
          @select-all="handleSelectAll"
          @item-contextmenu="handleContextMenu"
          @drop-folder="onDropFolder"
          @upload="fileInput?.click()" @new-folder="createFolder" />
        <GalleryView v-else
          :items="imageItems" :config="site.gallery" :selected-paths="selectedPaths" :select-mode="ui.multiSelect"
          @container="setContainer"
          @item-click="handleItemClick" @item-toggle="handleItemToggle"
          @item-longpress="handleLongPress" @item-contextmenu="handleContextMenu"
          @open="onGalleryOpen" />
      </div>

      <TrashView v-else-if="page === 'trash'" ref="trashRef" @changed="loadDir(state.path)" />
      <ShareRecordsView v-else-if="page === 'shares'" ref="sharesRef" @go-files="showFiles" />
      <CollectView v-else-if="page === 'collects'" ref="collectsRef" />
      <SettingsDialog v-else-if="page === 'settings'" ref="settingsRef" :key="settingsKey"
        :initial-group="settingsGroup" @changed="onOssChanged" />
      <LoginLogsView v-else ref="logsRef" />

      <div v-if="page === 'files'" class="status-bar">
        <span>共 {{ filteredItems.length }} 项</span>
        <span>已选 {{ selectedCount }} 项</span>
        <span>存储 {{ totalUsed }}</span>
        <span style="flex:1" />
        <span><kbd>Ctrl+A</kbd> 全选 · <kbd>Esc</kbd> 取消 · <kbd>Ctrl+V</kbd> 粘贴上传 · 拖拽上传 · 右键菜单</span>
      </div>
    </main>

    <!-- 手机底部导航 -->
    <nav class="mobile-tabbar">
      <button class="tab-item" :class="{ active: page === 'files' && !state.gallery }" @click="runAction('files')"><span class="tab-icon"><Icon name="folder" :size="19" /></span>文件</button>
      <button class="tab-item" :class="{ active: page === 'files' && state.gallery }" @click="runAction('gallery')"><span class="tab-icon"><Icon name="image" :size="19" /></span>图片</button>
      <button class="tab-item fab-item" @click="runAction('uploadFile')"><span class="tab-fab"><Icon name="plus" :size="24" /></span><span>上传</span></button>
      <button class="tab-item" :class="{ active: page === 'settings' }" @click="runAction('settings')"><span class="tab-icon"><Icon name="settings" :size="19" /></span>设置</button>
      <button class="tab-item" @click="ui.sidebarOpen = true"><span class="tab-icon"><Icon name="menu" :size="19" /></span>菜单</button>
    </nav>
  </div>

  <!-- 浮层菜单 -->
  <div v-if="menusVisible" class="pop-scrim" @click="closeMenus" />
  <div v-if="ui.createOpen" class="popover create-menu" :style="{ left: `${ui.anchor.x}px`, top: `${ui.anchor.y}px` }">
    <div class="popover-title">快速创建</div>
    <button class="popover-item" @click="runAction('uploadFile')"><Icon name="upload" :size="17" />上传文件</button>
    <button class="popover-item" @click="runAction('uploadDir')"><Icon name="folder" :size="17" />上传文件夹</button>
    <button class="popover-item" @click="runAction('createFolder')"><Icon name="folderPlus" :size="17" />新建文件夹</button>
  </div>
  <div v-if="ui.moreOpen" class="popover more-menu" :style="{ left: `${ui.anchor.x}px`, top: `${ui.anchor.y}px` }">
    <button v-if="isPhone" class="popover-item" @click="openNotepad"><Icon name="edit" :size="17" />在线记事本</button>
    <div class="popover-title">更多操作</div>
    <button class="popover-item" @click="runAction('hidden')"><Icon :name="state.showHidden ? 'eyeOff' : 'eye'" :size="17" />{{ state.showHidden ? '隐藏隐藏文件' : '显示隐藏文件' }}</button>
    <div class="popover-sep" />
    <button class="popover-item" @click="runAction('settings')"><Icon name="settings" :size="17" />站点设置<span class="pop-key">全部配置</span></button>
    <div class="popover-sep" />
    <button class="popover-item" @click="runAction('refresh')"><Icon name="refresh" :size="17" />刷新目录<span class="pop-key">F5</span></button>
    <button class="popover-item" @click="runAction('theme')"><Icon :name="theme === 'dark' ? 'sun' : 'moon'" :size="17" />{{ theme === 'dark' ? '浅色模式' : '深色模式' }}</button>
  </div>
  <div v-if="ui.userOpen" class="popover user-menu" :style="{ left: `${ui.anchor.x}px`, top: `${ui.anchor.y}px` }">
    <div class="popover-title">{{ currentUser || '当前用户' }}</div>
    <button class="popover-item" @click="runAction('password')"><Icon name="shield" :size="17" />修改密码</button>
    <button class="popover-item" @click="runAction('settings')"><Icon name="settings" :size="17" />站点设置</button>
    <button class="popover-item" @click="runAction('theme')"><Icon :name="theme === 'dark' ? 'sun' : 'moon'" :size="17" />切换主题</button>
    <div class="popover-sep" />
    <button class="popover-item danger" @click="runAction('logout')"><Icon name="logout" :size="17" />退出登录</button>
  </div>
  <div v-if="ui.context.open" ref="contextMenuEl" class="popover context-menu" :style="{ left: `${ui.context.x}px`, top: `${ui.context.y}px` }">
    <template v-for="a in contextActions" :key="a.key">
      <div v-if="a.sep" class="popover-sep" />
      <button class="popover-item" :class="{ danger: a.danger }" :disabled="a.disabled" @click="runAction(a.key)">
        <Icon :name="a.icon" :size="16" />{{ a.label }}
      </button>
    </template>
  </div>

  <!-- 全局浮层 -->
  <div v-if="dragActive && authed" class="drop-overlay">
    <div class="drop-card">
      <Icon name="upload" :size="46" style="color:var(--primary)" />
      <h2>释放以上传</h2>
      <p>将上传到 {{ state.path }}（拖到文件夹图标可指定目录）</p>
    </div>
  </div>
  <div v-if="box.visible" class="selection-box" :style="boxStyle" />

  <UploadPanel :open="uploadPanelOpen" :tasks="uploadTasks" :stats="uploadStats"
    @cancel="uploads.cancel" @retry="uploads.retry" @remove="uploads.remove"
    @clear="uploads.clearFinished" @cancel-all="uploads.cancelAll"
    @retry-failed="uploads.retryFailed" @close="uploadPanelOpen = false" />

  <PreviewDrawer :open="preview.open" :item="preview.item" :items="previewItems" :index="preview.index"
    @close="preview.open = false" @navigate="navigatePreview" />
  <Lightbox :open="lightbox.open" :items="imageItems" :index="lightbox.index"
    @close="lightbox.open = false" @update:index="i => lightbox.index = i" />

  <ChatWindow v-if="authed" :open="chatOpen" :file="chatFile" :directory="state.path"
    @close="chatOpen = false" @profile="chatOpen = false; openSettings('chat')" @unread="unreadChats = $event" @saved="refreshAfterUpload" />
  <NotepadDialog v-if="authed && notepadOpen" :user="currentUser" :directory="state.path"
    @close="notepadOpen = false" @saved="refreshAfterUpload" />

  <PromptDialog :open="promptCfg.open" :title="promptCfg.title" :label="promptCfg.label" :value="promptCfg.value"
    :placeholder="promptCfg.placeholder" :type="promptCfg.type" :hint="promptCfg.hint" :icon="promptCfg.icon"
    :confirm-text="promptCfg.confirmText" :busy="promptCfg.busy" :error="promptCfg.error" :wide="promptCfg.wide"
    @submit="submitPrompt" @close="promptCfg.open = false" />

  <PromptDialog :open="passwordState.open" title="目录已加密" label="访问密码" type="password"
    placeholder="请输入访问密码" icon="lock" confirm-text="解锁" :value="passwordState.value"
    :busy="passwordState.busy" :error="passwordState.error"
    hint="验证通过后当前会话内不再询问；多级加密需逐级验证。"
    @submit="submitPassword" @close="passwordState.open = false" />

  <ConfirmDialog :open="confirmCfg.open" :title="confirmCfg.title" :message="confirmCfg.message" :items="confirmCfg.items"
    :confirm-text="confirmCfg.confirmText" :danger="confirmCfg.danger" :busy="confirmCfg.busy"
    @confirm="submitConfirm" @close="confirmCfg.open = false" />

  <PropertiesDialog :open="propertiesCfg.open" :data="propertiesCfg.data" @close="propertiesCfg.open = false" />
  <ShareDialog :open="shareCfg.open" :item="shareCfg.item" @close="shareCfg.open = false"
               @created="sharesRef?.load?.()" />
  <DownloadLinkDialog :open="downloadLinkCfg.open" :item="downloadLinkCfg.item" :initial="downloadLinkCfg.initial"
                      @close="downloadLinkCfg.open = false" @generated="onLinkGenerated" />
  <DirectoryPicker :open="pickerCfg.open" :start-path="state.path" :title="pickerCfg.mode === 'move' ? '移动到…' : '复制到…'"
    @confirm="onPickerConfirm" @close="pickerCfg.open = false" />


  <SearchPanel :open="ui.globalSearch" :current-path="state.path" :local-items="state.entries"
    :is-phone="isPhone" :initial-query="searchSeed"
    @close="ui.globalSearch = false" @open-item="onSearchOpenItem" />

  <ToastHost />
  <input ref="fileInput" type="file" multiple hidden @change="onFileInputChange" />
  <input ref="dirInput" type="file" multiple webkitdirectory hidden @change="onDirInputChange" />
</template>
