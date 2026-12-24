<script setup>
// 每次只编辑一个页面，云存储使用各自的保存接口。
import { ref, reactive, computed, onMounted, nextTick } from 'vue'
import StorageOverview from './StorageOverview.vue'
import Icon from './Icon.vue'
import SettingField from './SettingField.vue'
import CosPanel from './CosPanel.vue'
import KodoPanel from './KodoPanel.vue'
import UssPanel from './UssPanel.vue'
import RootPathPicker from './RootPathPicker.vue'
import BackupPanel from './BackupPanel.vue'
import DeploymentPanel from './DeploymentPanel.vue'
import { settingsApi, ossApi, authApi, officeApi } from '../api/index.js'
import { setToken } from '../api/client.js'
import { toast, friendlyError } from '../composables/useToast.js'
import { formatDateTime } from '../utils/datetime.js'

const props = defineProps({ initialGroup: { type: String, default: '' } })
const emit = defineEmits(['changed'])
const searchInput = ref(null)
function focusSearch() { searchInput.value?.focus() }

const OSS_FIELDS = ['enabled', 'accessKeyId', 'accessKeySecret', 'securityToken', 'endpoint', 'region', 'domain', 'bucket', 'prefix', 'mountPath', 'secure']
const OSS_DEFAULTS = {
  enabled: false, accessKeyId: '', accessKeySecret: '', securityToken: '',
  endpoint: 'oss-cn-hangzhou.aliyuncs.com', region: 'oss-cn-hangzhou',
  bucket: '', domain: '', prefix: '', mountPath: '/oss', secure: true
}

/* ---------------- 简洁模式：只把最常用的设置放在主界面 ---------------- */
const BASIC_SECTIONS = [
  {
    id: 'general', title: '上传与文件处理', icon: 'folder',
    hint: '上传与文件处理的常用设置，按使用习惯调整即可。',
    keys: ['upload.maxFileSize', 'upload.conflictStrategy', 'upload.maxConcurrent', 'security.allowDeleteNonEmptyDir']
  },
  {
    id: 'general', title: '回收站', icon: 'trash',
    hint: '按存储类型开启。回收的文件保存在原存储中，仍占用空间。云端回收和恢复会产生复制请求。',
    keys: ['security.trashDays', 'security.trashLocal', 'security.trashOss', 'security.trashCos', 'security.trashKodo', 'security.trashUss']
  },
  {
    id: 'appearance', title: '图片与画廊', icon: 'gallery',
    hint: '图片在网格与画廊视图中的呈现方式。',
    keys: ['gallery.showFilename', 'gallery.fit', 'gallery.thumbnailSize']
  },
  {
    id: 'share', title: '分享设置', icon: 'link',
    hint: '生成分享链接时采用的默认策略。',
    keys: ['share.tempLinkTtl', 'share.qrSize', 'security.requireAuthDirectLink']
  },
  {
    id: 'office', title: 'Office 预览', icon: 'document',
    hint: '通过文档服务在浏览器中查看 Word / Excel / PowerPoint，修改后立即生效。',
    keys: ['preview.onlyOfficeEnabled', 'preview.officeEngine', 'preview.onlyOfficeUrl', 'preview.kkFileViewUrl', 'preview.onlyOfficePublicUrl', 'preview.onlyOfficeAllowPublic']
  },
  {
    id: 'chat', title: '在线客服', icon: 'chat', hint: '客户可通过链接发起匿名会话，无需网盘账号。',
    keys: ['chat.enabled', 'chat.avatar', 'chat.name', 'chat.welcome', 'chat.hours', 'chat.fileMB', 'chat.fileDays', 'chat.days', 'chat.images', 'chat.files', 'chat.sound']
  },
  {
    id: 'security', title: '账号与安全', icon: 'shield',
    hint: '管理登录验证码、访问控制与请求限流。',
    keys: ['security.captchaEnabled', 'security.captchaAfterFailures', 'server.trustProxy']
  }
]

const PROVIDERS = [
  { id: 'oss', title: '阿里云 OSS', label: '阿里云 OSS', icon: 'cloud' },
  { id: 'cos', title: '腾讯云 COS', label: '腾讯云 COS', icon: 'cloud' },
  { id: 'kodo', title: '七牛云 KODO', label: '七牛云 KODO', icon: 'cloud' },
  { id: 'uss', title: '又拍云 USS', label: '又拍云 USS', icon: 'cloud' }
]
const PROVIDER_IDS = PROVIDERS.map(p => p.id)
const isProvider = id => PROVIDER_IDS.includes(id)
const NAV = [
  { id: 'appearance', title: '基础设置', icon: 'gallery' },
  { id: 'general', title: '文件管理', icon: 'folder' },
  { id: 'office', title: 'Office 预览', icon: 'document' },
  { id: 'storage', title: '存储空间', icon: 'cloud' },
  { id: 'share', title: '分享设置', icon: 'link' },
  { id: 'security', title: '账号与安全', icon: 'shield' },
  { id: 'chat', title: '在线客服', icon: 'chat' },
  { id: 'account', title: '修改密码', icon: 'lock' },
  { id: 'advanced', title: '系统管理', icon: 'settings' }
]
const SYSTEM = [{ id: 'deployment', title: '部署状态' }, { id: 'backup', title: '备份与恢复' }]
const pages = [...NAV, ...PROVIDERS, ...SYSTEM]
const groupTitle = id => pages.find(n => n.id === id)?.title
const parentPage = id => isProvider(id) ? 'storage' : SYSTEM.some(s => s.id === id) ? 'advanced' : id
const advancedPage = { gallery: 'appearance', upload: 'general', preview: 'general', storage: 'storage', security: 'security', share: 'share' }
function fieldPage(key) {
  const section = BASIC_SECTIONS.find(s => s.keys.includes(key))
  if (section) return section.id
  return advancedPage[key.split('.')[0]] || 'advanced'
}

/** 面向普通用户改写文案：用「做什么」替代技术名词。 */
const LABEL_OVERRIDES = {
  'upload.maxFileSize': { label: '单个文件大小上限', hint: '超过上限的文件将被拒绝上传，常用取值：512MB、1GB、2GB。' },
  'upload.conflictStrategy': { label: '遇到同名文件时', hint: '上传或新建时若目标位置已存在同名文件，按此处选择的策略处理。' },
  'upload.maxConcurrent': { label: '同时上传的文件数', hint: '网络带宽有限时调小更稳定，默认 3。' },
  'gallery.showFilename': { label: '在图片下方显示文件名' },
  'gallery.fit': { label: '图片显示方式', hint: '「裁剪填满」版面更整齐，「完整显示」不裁切图片。' },
  'gallery.thumbnailSize': { label: '缩略图清晰度', hint: '数值越大越清晰，加载耗时也相应增加。默认 200。' },
  'share.tempLinkTtl': { label: '临时直链默认有效期', hint: '支持 30m / 24h / 7d 等写法，到期后链接自动失效。' },
  'security.captchaEnabled': { label: '登录时要求图形验证码', hint: '用于拦截自动化爆破与撞库尝试，建议保持开启。' },
  'security.allowPrivateEndpoints': { label: '允许探测内网存储地址', hint: '默认关闭。自建 NAS / MinIO 等内网存储才需要开启；云元数据与本机地址即使开启也会被拒绝。' },
  'preview.onlyOfficeEnabled': { label: '启用 Word / Excel / PPT 在线预览', hint: '关闭后这些文件只能下载。开启时需要一个可访问的文档服务。' },
  'preview.officeEngine': { label: '预览引擎', hint: 'ONLYOFFICE 提供完整编辑器界面，需要自建服务；kkFileView 只需一个地址；微软在线预览无需部署，但文件地址会提交给微软。切换后需刷新页面才会按新引擎重建编辑器。' },
  'preview.onlyOfficeUrl': { label: 'Document Server 地址', hint: 'ONLYOFFICE 文档服务的根地址（不要带 api.js）。后期更换服务器直接改这里即可，无需重启服务。' },
  'preview.kkFileViewUrl': { label: 'kkFileView 服务地址', hint: 'kkFileView 的根地址，形如 http://192.168.1.10:8012，不要带 /onlinePreview。该服务需能访问本站的临时直链。' },
  'preview.onlyOfficePublicUrl': { label: '本站对外访问地址', hint: '文档服务要从它自己的网络拉取文件。若本站只监听本机或内网，必须填一个文档服务能访问到的公网地址，否则预览会失败。' },
  'preview.onlyOfficeAllowPublic': { label: '我确认可以把文件内容交给该文档服务', hint: '使用公共文档服务（ewbang.com、微软在线预览、公网 kkFileView）时必须勾选。未勾选时即使开启预览也不会生效，文件不会被发送出去。自建服务无需勾选。' }
}

const data = ref(null)
const ossInfo = ref(null)
const loading = ref(false)
const busy = ref(false)
const testing = ref(false)
const activeGroup = ref('general')
const confirmingReset = ref(false)
const resetKeys = ref(new Set())
const notice = reactive({ type: '', text: '' })
/** 云存储保存 / 测试的告警按服务商就近显示，不再只丢到可能滚出视口的顶部提示条 */
const warnings = ref([])
const conflict = ref(false)
const confirmLeave = ref(false)
const ossTestMsg = reactive({ type: '', text: '' })
const ossFix = ref(null)
const officeStatus = ref(null)
const officeTesting = ref(false)
const officeTestMsg = reactive({ type: '', text: '' })
// JWT 密钥只写不读：输入框保存后立即清空，状态用 officeStatus.jwtEnabled 表示。
const jwtDraft = ref('')
const jwtBusy = ref(false)
const jwtMsg = reactive({ type: '', text: '' })
const values = reactive({})
const original = reactive({})
const oss = reactive({ ...OSS_DEFAULTS })
const ossOriginal = reactive({ ...OSS_DEFAULTS })
const ossVerify = ref(false)
const ossAdvanced = ref(false)
const ossSecretVisible = ref(false)
const cosRef = ref(null)
const cosDirtyFlag = ref(false)
const kodoRef = ref(null)
const kodoDirtyFlag = ref(false)
const ussRef = ref(null)
const ussDirtyFlag = ref(false)

/* ---------------- 设置项搜索 ---------------- */
const searchQuery = ref('')
const searchOpen = ref(false)
const pendingPage = ref('')
const reviewing = ref(false)
const newProvider = computed(() => isProvider(activeGroup.value) && !configured({ id: activeGroup.value }))
const providerPanel = computed(() => ({ cos: cosRef.value, kodo: kodoRef.value, uss: ussRef.value })[activeGroup.value])
const review = computed(() => providerPanel.value?.review() || {
  name: oss.bucket, mount: oss.mountPath, enabled: oss.enabled, verify: ossVerify.value
})
const currentNav = computed(() => parentPage(activeGroup.value))
const configured = p => !!(data.value?.[p.id]?.configured || data.value?.[p.id]?.enabled || data.value?.[p.id]?.effective)
const storageProviders = computed(() => PROVIDERS.map(p => ({ ...p, configured: configured(p) })))
const keywords = {
  'upload.maxFileSize': '上传太小 大文件 限制',
  'upload.maxConcurrent': '上传速度 并发',
  'preview.onlyOfficeEnabled': '文档打不开 office',
  'security.requireAuthDirectLink': '防盗链'
}
const searchResults = computed(() => {
  const q = searchQuery.value.trim().toLowerCase()
  if (!q) return []
  const aliases = { backup: '搬家 恢复', storage: '本地 网盘位置', account: '修改管理员密码 更改密码 password' }
  const found = pages
    .filter(p => [p.title, p.id, aliases[p.id]].join(' ').toLowerCase().includes(q))
    .map(p => ({ key: p.title, label: p.title, group: p.id, groupLabel: groupTitle(parentPage(p.id)) }))
  for (const [key, item] of itemMap.value) {
    const label = LABEL_OVERRIDES[key]?.label || item.label
    const hay = `${keywords[key] || ''} ${label} ${key} ${item.hint || ''} ${LABEL_OVERRIDES[key]?.hint || ''}`.toLowerCase()
    if (!hay.includes(q)) continue
    const group = fieldPage(key)
    found.push({ key, label, group, groupLabel: groupTitle(group) })
  }
  return found.slice(0, 8)
})
function gotoResult(r) {
  if (!selectGroup(r.group)) return
  searchQuery.value = ''
  searchOpen.value = false
  nextTick(() => {
    const el = r.group === 'account' ? document.querySelector('.pw-card')
      : document.getElementById('field-' + r.key) || (r.key.startsWith('preview.') && basicKeys.value.has(r.key) ? document.getElementById('field-preview.onlyOfficeEnabled') : null)
    const details = el?.closest('details')
    if (details) details.open = true
    el?.scrollIntoView({ block: 'center', behavior: 'smooth' })
    if (!el) return
    el.classList.add('sf-highlight')
    setTimeout(() => el.classList.remove('sf-highlight'), 2200)
  })
}
/* ---------------- 账户安全 / 重置密码 ---------------- */
const pwInfo = ref(null)
const pwBusy = ref(false)
const pwVisible = ref(false)
const pwNotice = reactive({ type: '', text: '' })
const pwForm = reactive({ current: '', next: '', confirm: '' })
const confirmingRevert = ref(false)

const sourceLabel = { database: '你设置过的密码', env: '安装时的密码', default: '出厂默认密码' }
const sourceText = { database: '已自定义', env: '安装配置', file: '安装配置', default: '默认值' }

const pwStrength = computed(() => {
  const v = pwForm.next
  if (!v) return { level: 0, text: '尚未输入' }
  let score = 0
  if (v.length >= 8) score++
  if (v.length >= 12) score++
  if (/[a-z]/.test(v) && /[A-Z]/.test(v)) score++
  if (/\d/.test(v)) score++
  if (/[^a-zA-Z0-9]/.test(v)) score++
  const level = Math.min(3, Math.max(1, Math.round(score / 1.7)))
  return { level, text: ['', '较弱', '中等', '较强'][level] }
})

function setPwNotice(type, text) { pwNotice.type = type; pwNotice.text = text }
function setNotice(type, text) { notice.type = type; notice.text = text }

const itemMap = computed(() => {
  const m = new Map()
  for (const g of data.value?.groups || []) for (const it of g.items) m.set(it.key, it)
  return m
})
const basicKeys = computed(() => new Set(BASIC_SECTIONS.flatMap(s => s.keys)))
const advancedGroups = computed(() => (data.value?.groups || [])
  .map(g => ({ ...g, items: g.items.filter(it => !basicKeys.value.has(it.key)) }))
  .filter(g => g.items.length))

function meta(key) {
  const it = itemMap.value.get(key)
  if (!it) return { key, label: key, type: 'text' }
  return { ...it, ...(LABEL_OVERRIDES[key] || {}) }
}

/**
 * 字段条件显示：schema 里的 showWhen 声明「仅当某个键取到指定值时才显示」，
 * 目前用于按预览引擎隐藏无关的地址输入框，避免三个引擎的配置混在一起。
 */
function visibleKeys(sec) {
  return sec.keys.filter(key => {
    if (sec.id === 'office' && key !== 'preview.onlyOfficeEnabled' && !values['preview.onlyOfficeEnabled']) return false
    const rule = meta(key).showWhen
    if (!rule) return true
    return Array.isArray(rule.in) ? rule.in.includes(values[rule.key]) : true
  })
}

const officeEngine = computed(() => String(values['preview.officeEngine'] || 'onlyoffice'))

/** 内网 / 回环地址视为自建部署，不需要勾选数据外发同意。 */
function isPrivateHost(host) {
  const h = String(host || '').toLowerCase()
  if (!h) return true
  if (h === 'localhost' || h === '::1' || h.endsWith('.local')) return true
  if (/^(127\.|10\.|192\.168\.|169\.254\.)/.test(h)) return true
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(h)) return true
  return false
}

function hostOf(value) {
  try { return new URL(String(value || '')).hostname.toLowerCase() } catch { return '' }
}

/**
 * 当前表单值是否属于「公共文档服务且尚未确认」。
 * 用表单值而不是已保存状态计算，勾选/切换引擎时提示能即时出现或消失。
 */
const officeNeedsConsent = computed(() => {
  if (!values['preview.onlyOfficeEnabled'] || values['preview.onlyOfficeAllowPublic']) return false
  if (officeEngine.value === 'microsoft') return true
  if (officeEngine.value === 'kkfileview') {
    const host = hostOf(values['preview.kkFileViewUrl'])
    return !!host && !isPrivateHost(host)
  }
  return /ewbang\.com/i.test(String(values['preview.onlyOfficeUrl'] || ''))
})

function displayValue(item, raw) {
  if (item.type === 'list') return Array.isArray(raw) ? raw.join('\n') : String(raw ?? '')
  if (raw === undefined || raw === null) return ''
  return raw
}

async function load() {
  loading.value = true
  try {
    const d = await settingsApi.get()
    data.value = d
    for (const key of Object.keys(values)) delete values[key]
    for (const key of Object.keys(original)) delete original[key]
    for (const g of d.groups || []) {
      for (const item of g.items) {
        const v = displayValue(item, d.values?.[item.key])
        values[item.key] = v
        original[item.key] = v
      }
    }
    const s = d.oss?.settings || {}
    const o = { ...OSS_DEFAULTS }
    for (const k of OSS_FIELDS) {
      if (k === 'accessKeySecret' || k === 'securityToken') o[k] = ''
      else if (k === 'enabled') o[k] = !!d.oss?.enabled
      else if (k === 'secure') o[k] = s.secure !== false
      else o[k] = s[k] ?? OSS_DEFAULTS[k]
    }
    Object.assign(oss, o)
    Object.assign(ossOriginal, o)
    ossInfo.value = d.oss
    resetKeys.value = new Set()
    confirmingReset.value = false
    pwInfo.value = await authApi.passwordInfo().catch(() => null)
    officeStatus.value = await officeApi.settings().catch(() => null)
  } catch (err) {
    setNotice('error', friendlyError(err))
  } finally { loading.value = false }
}

async function onProviderChanged() {
  if (busy.value) return
  await load()
  emit('changed')
}


const GROUP_ALIAS = {
  upload: 'general', gallery: 'appearance',
  preview: 'office'
}

onMounted(async () => {
  reviewing.value = false
  jwtDraft.value = ''
  pendingPage.value = ''
  let last = 'general'
  try { last = localStorage.getItem('cd-settings-page') || last } catch {}
  const target = GROUP_ALIAS[props.initialGroup] || props.initialGroup || last
  activeGroup.value = pages.some(n => n.id === target) ? target : 'appearance'
  ossVerify.value = false
  ossAdvanced.value = false
  ossSecretVisible.value = false
  confirmLeave.value = false
  conflict.value = false
  warnings.value = []

  searchQuery.value = ''
  searchOpen.value = false
  setNotice('', '')
  setPwNotice('', '')
  officeTestMsg.type = ''
  officeTestMsg.text = ''
  pwForm.current = ''; pwForm.next = ''; pwForm.confirm = ''
  confirmingRevert.value = false
  confirmingRemoveOss.value = false
  cosDirtyFlag.value = false
  kodoDirtyFlag.value = false
  ussDirtyFlag.value = false
  await load()

  await nextTick()
  try {
    document.querySelector('.settings-nav-item.active')?.scrollIntoView({ block: 'nearest', inline: 'center' })
  } catch { /* ignore */ }
})

function selectGroup(id) {
  if (saving.value) return false
  searchOpen.value = false
  if (id !== activeGroup.value && hasDraft.value) {
    pendingPage.value = id
    confirmLeave.value = true
    return false
  }
  if (activeGroup.value === 'account' && id !== 'account') clearPasswordForm()
  activeGroup.value = id
  reviewing.value = false
  try { localStorage.setItem('cd-settings-page', parentPage(id)) } catch {}
  ossTestMsg.type = ossTestMsg.text = ''
  ossSecretVisible.value = false
  ossVerify.value = false
  confirmLeave.value = false
  confirmingReset.value = confirmingRemoveOss.value = false
  setNotice('', '')
  nextTick(() => {
    document.querySelector('.settings-nav-item.active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    document.querySelector('.settings-pane')?.scrollTo({ top: 0 })
  })
  return true
}
function isDirty(key) { return String(values[key]) !== String(original[key]) }
const changedKeys = computed(() => Object.keys(buildPatch()))
const cloudDirty = computed(() => ({ oss: ossDirty(), cos: cosDirtyFlag.value, kodo: kodoDirtyFlag.value, uss: ussDirtyFlag.value })[activeGroup.value])
const anyDirty = computed(() => !!cloudDirty.value || changedKeys.value.length > 0)
const hasDraft = computed(() => anyDirty.value || !!jwtDraft.value || Object.values(pwForm).some(Boolean))
const visibleAdvanced = computed(() => advancedGroups.value.filter(g => fieldPage(g.items[0].key) === activeGroup.value))
function discard() {
  const target = pendingPage.value
  confirmLeave.value = false
  if (!target) return
  Object.assign(values, original)
  Object.assign(oss, ossOriginal)
  resetKeys.value = new Set()
  if (target !== activeGroup.value) jwtDraft.value = pwForm.current = pwForm.next = pwForm.confirm = ''
  cosDirtyFlag.value = kodoDirtyFlag.value = ussDirtyFlag.value = false
  conflict.value = false
  if (target === activeGroup.value && isProvider(target)) load()
  selectGroup(target)
}
const currentWarnings = computed(() => warnings.value.filter(w => w.provider === activeGroup.value))
function ossDirty() { return OSS_FIELDS.some(k => String(oss[k]) !== String(ossOriginal[k])) }

/* ---------------- 关闭前确认与冲突重载 ---------------- */
const backupBusy = ref(false)
const saving = computed(() => busy.value || pwBusy.value || jwtBusy.value || backupBusy.value)
defineExpose({ hasDraft, saving, focusSearch, activeGroup })
async function reloadAll() {
  await load()
  conflict.value = false
  setNotice('info', '已载入最新设置。刚才未保存的修改需要重新填一次。')
}

/* ---------------- 云存储：状态展示与移除网页配置 ---------------- */
const confirmingRemoveOss = ref(false)
const ossSourceLabel = computed(() => ({
  web: '本机设置 · 当前生效', file: '安装配置', env: '安装配置', none: '未配置'
}[ossInfo.value?.source] || '—'))
const allMounts = computed(() => ossInfo.value?.mounts || [])

async function onRemoveOss() {
  if (!confirmingRemoveOss.value) { confirmingRemoveOss.value = true; return }
  if (busy.value) return
  busy.value = true
  setNotice('', '')
  try {
    await ossApi.remove()
    confirmingRemoveOss.value = false
    await load()
    emit('changed')
    setNotice('success', '网页配置已移除，已回退到安装时的配置。')
    toast.success('已移除网页云存储配置')
  } catch (err) { setNotice('error', friendlyError(err)) }
  finally { busy.value = false }
}

function markReset(key) {
  const next = new Set(resetKeys.value)
  next.add(key)
  resetKeys.value = next
}
function undoReset(key) {
  const next = new Set(resetKeys.value)
  next.delete(key)
  resetKeys.value = next
}

function buildPatch() {
  const patch = {}
  for (const g of data.value?.groups || []) {
    for (const item of g.items) {
      if (fieldPage(item.key) !== activeGroup.value) continue
      if (resetKeys.value.has(item.key)) patch[item.key] = '__reset__'
      else if (isDirty(item.key)) patch[item.key] = values[item.key]
    }
  }
  return patch
}

function deriveRegion(ep, region) {
  if (region) return region
  const m = String(ep || '').trim().match(/^(oss-[a-z0-9-]+)\.aliyuncs\.com$/i)
  return m ? m[1].toLowerCase() : ''
}

function ossPayload() {
  const p = {}
  for (const k of OSS_FIELDS) p[k] = oss[k]
  p.region = deriveRegion(p.endpoint, p.region)
  p.verify = ossVerify.value
  return p
}

const ossRootPicker = ref(false)
const ossCanBrowse = computed(() =>
  (!!oss.bucket && !!oss.endpoint && !!oss.accessKeyId) ||
  (!!ossInfo.value?.source && ossInfo.value.source !== 'none'))
function onOssPickRoot(p) { oss.prefix = p }

async function onSave() {
  if (busy.value || loading.value) return
  if (!anyDirty.value) return
  if (newProvider.value && !reviewing.value) {
    reviewing.value = true
    confirmLeave.value = false
    document.querySelector('.settings-pane')?.scrollTo({ top: 0 })
    return
  }
  busy.value = true
  confirmLeave.value = false
  setNotice('', '')
  conflict.value = false
  warnings.value = []
  try {
    const provider = activeGroup.value
    if (isProvider(provider)) {
      const result = provider === 'oss' ? await ossApi.save(ossPayload()) : await providerPanel.value.save()
      if (result?.warning) warnings.value = [{ provider, text: result.warning, level: result.warningLevel || 'error' }]
    } else {
      await settingsApi.save(buildPatch(), data.value?.revision ?? null)
    }
    await load()
    emit('changed')
    if (!notice.text) setNotice('success', warnings.value.length ? '已保存，请检查下方提示。' : '本页设置已保存。')
  } catch (err) {
    if (err?.code === 'SETTINGS_CONFLICT' || err?.status === 409) {
      conflict.value = true
      setNotice('error', '设置已在其他页面修改，请重新载入后再试。')
    } else {
      setNotice('error', friendlyError(err))

    }
  } finally {
    reviewing.value = false
    busy.value = false
  }
}

async function onTest() {
  if (testing.value || busy.value) return
  testing.value = true
  ossTestMsg.type = ''
  ossTestMsg.text = ''
  ossFix.value = null
  setNotice('', '')
  try {
    const r = await ossApi.test(ossPayload())
    ossTestMsg.type = 'success'
    const dirCount = Array.isArray(r?.root?.dirs) ? r.root.dirs.length : (Number(r?.root?.dirCount) || 0)
    const rootText = r?.root
      ? (r.root.empty
          ? `，根路径「${r.root.path || '存储桶根目录'}」下暂无内容`
          : `，根路径「${r.root.path || '存储桶根目录'}」下有 ${dirCount} 个文件夹、${r.root.files || 0} 个文件${r.root.truncated ? '（仅统计前 1000 项）' : ''}`)
      : ''
    ossTestMsg.text = `连接正常：${r.bucket} @ ${r.endpoint}${rootText}。`
  } catch (err) {
    ossTestMsg.type = 'error'
    ossTestMsg.text = friendlyError(err)
    const d = err?.details
    if (d?.kind === 'endpoint-mismatch' && d.suggestEndpoint) {
      ossFix.value = { endpoint: d.suggestEndpoint, region: d.suggestRegion || '', was: d.endpoint || oss.endpoint }
    }
  } finally { testing.value = false }
}

async function applyOssFix() {
  if (!ossFix.value || testing.value || busy.value) return
  oss.endpoint = ossFix.value.endpoint
  if (ossFix.value.region) oss.region = ossFix.value.region
  ossFix.value = null
  await onTest()
}

async function onOfficeTest() {
  if (officeTesting.value || busy.value) return
  officeTesting.value = true
  officeTestMsg.type = ''
  officeTestMsg.text = ''
  try {
    const r = await officeApi.test(values['preview.onlyOfficeUrl'])
    officeTestMsg.type = 'success'
    officeTestMsg.text = r.message || '连接正常'
  } catch (err) {
    officeTestMsg.type = 'error'
    officeTestMsg.text = friendlyError(err)
  } finally { officeTesting.value = false }
}

/**
 * 保存 / 清除 ONLYOFFICE 的 JWT 密钥。
 * 服务端加密入库并热重载配置，因此不需要重启容器；输入框保存后立即清空，
 * 页面上只留「已配置 / 未配置」的状态，避免密钥在界面里可见。
 */
async function saveJwt(secret) {
  if (jwtBusy.value) return
  jwtBusy.value = true
  jwtMsg.type = ''
  jwtMsg.text = ''
  try {
    officeStatus.value = await officeApi.setJwt(secret)
    jwtDraft.value = ''
    jwtMsg.type = 'success'
    jwtMsg.text = secret ? '密钥已保存，立即生效' : '密钥已清除'
  } catch (err) {
    jwtMsg.type = 'error'
    jwtMsg.text = friendlyError(err)
  } finally { jwtBusy.value = false }
}

async function onReset() {
  if (!confirmingReset.value) { confirmingReset.value = true; return }
  if (busy.value) return
  busy.value = true
  setNotice('', '')
  try {
    await settingsApi.reset()
    await load()
    emit('changed')
    toast.success('已恢复全部默认设置')
    setNotice('success', '已恢复默认设置。云存储配置与文件数据不受影响。')
  } catch (err) { setNotice('error', friendlyError(err)) }
  finally { busy.value = false; confirmingReset.value = false }
}

function clearPasswordForm() {
  pwForm.current = pwForm.next = pwForm.confirm = ''
  pwVisible.value = confirmingRevert.value = false
  setPwNotice('', '')
}

async function onChangePassword() {
  if (pwBusy.value) return
  if (!pwForm.current || !pwForm.next) { setPwNotice('error', '请填写当前密码与新密码'); return }
  if (pwForm.next !== pwForm.confirm) { setPwNotice('error', '两次输入的新密码不一致'); return }
  pwBusy.value = true
  setPwNotice('', '')
  try {
    const result = await authApi.changePassword(pwForm.current, pwForm.next)
    if (result?.accessToken) setToken(result.accessToken)
    clearPasswordForm()
    pwInfo.value = await authApi.passwordInfo().catch(() => result?.password)
    toast.success('管理员密码已更新')
    setPwNotice('success', '密码已更新。其他设备会被登出，当前页面保持登录。')
  } catch (err) {
    setPwNotice('error', friendlyError(err))
  } finally { pwBusy.value = false }
}

async function onRevertPassword() {
  if (!confirmingRevert.value) { confirmingRevert.value = true; return }
  if (pwBusy.value) return
  pwBusy.value = true
  setPwNotice('', '')
  try {
    const result = await authApi.revertPassword(pwForm.current)
    if (result?.accessToken) setToken(result.accessToken)
    clearPasswordForm()
    pwInfo.value = await authApi.passwordInfo().catch(() => result?.password)
    toast.success('已回退到初始密码')
    setPwNotice('warn', '已删除你设置过的密码，现在使用安装时的密码。如果那是出厂默认密码，请尽快重新设置。')
  } catch (err) {
    setPwNotice('error', friendlyError(err))
  } finally { pwBusy.value = false; confirmingRevert.value = false }
}
</script>

<template>
  <section class="settings-screen" aria-label="站点设置">
    <div v-if="loading" class="oss-loading"><div class="spinner" /><span>正在读取设置…</span></div>

    <template v-else-if="data">
      <div v-if="notice.text" class="oss-notice" :class="notice.type">
        <Icon :name="notice.type === 'success' ? 'checkCircle' : 'info'" :size="16" />
        <span>{{ notice.text }}</span>
      </div>

      <div v-if="conflict" class="settings-conflict">
        <Icon name="info" :size="16" />
        <span>检测到设置已被别的页面改过。为了避免互相覆盖，这次没有保存网页设置。</span>
        <button class="btn btn-sm" type="button" :disabled="busy" @click="reloadAll">放弃当前修改并重新载入</button>
      </div>

      <div v-if="confirmLeave" class="settings-leave-bar" role="alertdialog" aria-label="有未保存的改动">
        <Icon name="info" :size="16" />
        <span>有未保存的修改，是否放弃？</span>
        <button class="btn btn-sm" type="button" @click="confirmLeave = false">继续编辑</button>
        <button class="btn btn-sm btn-danger" type="button" @click="discard">放弃修改</button>
      </div>

      <div class="settings-toolbar">
        <div class="settings-search">
          <Icon name="search" :size="15" />
          <input ref="searchInput" v-model="searchQuery" class="input" type="search" placeholder="搜索设置项，例如「上传」「验证码」"
                 aria-label="搜索设置项" @focus="searchOpen = true" @input="searchOpen = true"
                 @keydown.esc.stop="searchQuery = ''; searchOpen = false" @keydown.enter.prevent="searchResults.length && gotoResult(searchResults[0])" />
          <button v-if="searchQuery" class="settings-search-clear" type="button" aria-label="清空搜索"
                  @click="searchQuery = ''; searchOpen = false">清空</button>
        </div>
        <div v-if="searchQuery && searchOpen" class="settings-search-results">
          <button v-for="r in searchResults" :key="r.key" class="settings-search-result" type="button" @click="gotoResult(r)">
            <span>{{ r.label }}</span><span class="hint">{{ r.groupLabel }}</span>
          </button>
          <p v-if="!searchResults.length" class="hint">没有找到相关设置项</p>
        </div>
      </div>

      <div class="settings-layout" :inert="busy">
        <nav class="settings-nav" aria-label="设置分组">
          <button v-for="n in NAV" :key="n.id" class="settings-nav-item"
            :class="{ active: currentNav === n.id }" :aria-current="currentNav === n.id ? 'page' : undefined"
            @click="selectGroup(n.id)">
            <Icon :name="n.icon" :size="17" /><span>{{ n.title }}</span>
            <i v-if="currentNav === n.id && hasDraft" class="settings-dot" />
          </button>
        </nav>


        <div class="settings-pane" role="tabpanel" :aria-label="groupTitle(activeGroup)">
          <button v-if="currentNav !== activeGroup" class="btn btn-sm sc-back" @click="selectGroup(currentNav)">← 返回{{ groupTitle(currentNav) }}</button>
          <StorageOverview v-if="activeGroup === 'storage'" :data="data" :providers="storageProviders" @select="selectGroup" />
          <div v-if="newProvider" class="sc-guide">1　选择服务　 →　 <strong v-if="!reviewing">2　填写凭证与测试连接</strong><span v-else>2　填写凭证与测试连接</span>　 →　 3　确认配置</div>
          <section v-if="reviewing" class="settings-card">
            <h3>确认添加{{ groupTitle(activeGroup) }}</h3>
            <p>存储桶或服务名称　{{ review.name || '未填写' }}</p>
            <p>挂载目录　{{ review.mount }}</p>
            <p>{{ review.enabled ? '保存后启用挂载' : '只保存草稿，暂不挂载' }} · {{ review.verify ? '保存前验证连接' : '保存时不额外验证连接' }}</p>
            <button class="btn" :disabled="busy" @click="reviewing = false">返回编辑</button>
          </section>
          <div v-if="currentWarnings.length" class="settings-inline-warnings">
            <div v-for="(w, i) in currentWarnings" :key="i" class="oss-notice" :class="w.level === 'error' ? 'error' : 'info'">
              <Icon name="info" :size="16" /><span>{{ w.text }}</span>
            </div>
          </div>

          <!-- ========== 常用设置 ========== -->
          <section v-for="sec in BASIC_SECTIONS" v-show="activeGroup === sec.id" :key="sec.title">
            <div class="settings-section-head">
              <h3>{{ sec.title }}</h3>
              <p>{{ sec.hint }}</p>
            </div>
            <div class="settings-card">
              <SettingField v-for="key in visibleKeys(sec)" :key="key"
                :item="meta(key)"
                :model-value="values[key]"
                :source-label="data.sources?.[key]?.source === 'database' ? '已自定义' : ''"
                :source-accent="data.sources?.[key]?.source === 'database'"
                :reset="resetKeys.has(key)"
                @update:model-value="v => values[key] = v"
                @reset="markReset(key)" @undo-reset="undoReset(key)" />
            </div>

            <div v-if="sec.id === 'office' && values['preview.onlyOfficeEnabled']" class="settings-card office-card">
              <div v-if="officeEngine === 'onlyoffice'" class="office-status-row">
                <Icon name="info" :size="16" />
                <span>
                  文档服务签名：<strong>{{ officeStatus?.jwtEnabled ? '已启用' : '未启用' }}</strong>
                  <template v-if="officeStatus?.jwtSource === 'env'">（密钥来自容器环境变量 ONLYOFFICE_JWT_SECRET，网页无法修改）</template>
                  <template v-else-if="officeStatus?.jwtEnabled">（密钥已加密保存在本站，可在下方随时更换）</template>
                  <template v-else>（Document Server 开了 JWT 时必须填写，否则预览报「文档安全令牌格式不正确 -20」）</template>
                </span>
              </div>

              <div v-if="officeEngine === 'onlyoffice' && officeStatus?.jwtSource !== 'env'" class="jwt-setup">
                <label class="sf-label" for="jwt-secret-input">JWT 密钥</label>
                <div class="jwt-row">
                  <input id="jwt-secret-input" v-model="jwtDraft" class="input" type="password"
                    spellcheck="false" autocomplete="new-password"
                    placeholder="粘贴与 Document Server 一致的 JWT_SECRET" />
                  <button class="btn" type="button" :disabled="jwtBusy || !jwtDraft.trim()" @click="saveJwt(jwtDraft.trim())">
                    {{ jwtBusy ? '保存中…' : '保存密钥' }}
                  </button>
                  <button v-if="officeStatus?.jwtEnabled" class="btn" type="button" :disabled="jwtBusy" @click="saveJwt('')">
                    清除
                  </button>
                </div>
                <span class="hint">保存后立即生效，不需要重启容器；密钥加密存储，页面不会回显。</span>
                <span v-if="jwtMsg.text" class="hint test-result" :class="jwtMsg.type">{{ jwtMsg.text }}</span>
              </div>
              <div v-if="officeNeedsConsent" class="oss-notice error">
                <Icon name="shield" :size="16" />
                <span>当前是公共文档服务：开启预览会把文件内容发给第三方。请勾选「我确认可以把文件内容交给该文档服务」，或改用你自己的文档服务地址；未确认前预览不会生效。</span>
              </div>
              <p class="hint office-explain">
                <template v-if="officeEngine === 'onlyoffice'">浏览器加载文档服务的编辑器，文档服务再通过短时效签名直链从本站读取文件——因此它必须能访问到本站。预览为只读模式，不会修改或覆盖原文件。</template>
                <template v-else>预览页由所选文档服务渲染，它同样通过短时效签名直链从本站读取文件，因此必须能访问到本站。iframe 内为只读视图，不会修改原文件。</template>
              </p>
              <div v-if="officeEngine === 'onlyoffice'" class="pw-actions">
                <button class="btn" type="button" :disabled="officeTesting" @click="onOfficeTest">
                  <Icon name="refresh" :size="15" />{{ officeTesting ? '测试中…' : '测试连接' }}
                </button>
                <span v-if="officeTestMsg.text" class="hint test-result" :class="officeTestMsg.type">{{ officeTestMsg.text }}</span>
                <span v-else class="hint">使用上方当前填写的地址探测，不需要先保存。</span>
              </div>
            </div>

          </section>

          <section v-if="activeGroup === 'account'">
            <div class="settings-section-head">
              <h3>修改密码</h3>
              <p>修改后，其他设备需要重新登录，当前设备保持登录。</p>
            </div>
            <div v-if="pwInfo?.weak" class="oss-notice error pw-alert">
              <Icon name="shield" :size="16" />
              <span>
                {{ pwInfo.isDefault ? '你还在用出厂默认密码 admin123' : '你当前的管理员密码太简单或太常见' }}。
                这个默认密码是公开的，任何扫到你的地址的人都能登录。请立即改成 12 位以上、不含常见词的随机密码。
              </span>
            </div>
            <div class="settings-card pw-card">
              <div class="pw-card-head">
                <div class="pw-card-title">
                  <Icon name="lock" :size="17" />
                  <div>
                    <strong>管理员密码</strong>
                    <p>
                      {{ pwInfo?.username }} · {{ pwInfo?.source === 'database' ? '数据库账号' : sourceLabel[pwInfo?.source] }}
                      <template v-if="pwInfo?.updatedAt"> · 上次修改 {{ formatDateTime(pwInfo.updatedAt) }}</template>
                    </p>
                  </div>
                </div>
              </div>

              <form class="pw-form" @submit.prevent="onChangePassword">
                <input type="hidden" autocomplete="username" :value="pwInfo?.username" />
                <div class="field">
                  <label for="pw-current">当前密码</label>
                  <input id="pw-current" v-model="pwForm.current" class="input" :type="pwVisible ? 'text' : 'password'"
                         autocomplete="current-password" spellcheck="false" placeholder="请输入当前正在使用的密码" />
                </div>
                <div class="field">
                  <label for="pw-next">新密码</label>
                  <input id="pw-next" v-model="pwForm.next" class="input" :type="pwVisible ? 'text' : 'password'"
                         autocomplete="new-password" spellcheck="false" placeholder="8–128 位，至少包含两类字符" />
                  <div class="pw-strength" :class="`level-${pwStrength.level}`">
                    <i v-for="n in 3" :key="n" :class="{ on: pwStrength.level >= n }" />
                    <span>{{ pwStrength.text }}</span>
                  </div>
                </div>
                <div class="field">
                  <label for="pw-confirm">确认新密码</label>
                  <input id="pw-confirm" v-model="pwForm.confirm" class="input" :type="pwVisible ? 'text' : 'password'"
                         autocomplete="new-password" spellcheck="false" placeholder="再输入一次新密码" />
                </div>

                <div v-if="pwNotice.text" class="oss-notice" :class="pwNotice.type">
                  <Icon :name="pwNotice.type === 'success' ? 'checkCircle' : 'info'" :size="16" />
                  <span>{{ pwNotice.text }}</span>
                </div>

                <div class="pw-actions">
                  <label class="oss-check"><input v-model="pwVisible" type="checkbox" /><span>显示密码</span></label>
                  <span style="flex:1" />
                  <button v-if="pwInfo?.source === 'database'" class="btn" type="button" :disabled="pwBusy" @click="onRevertPassword">
                    {{ confirmingRevert ? '确认回退？' : '回退到初始密码' }}
                  </button>
                  <button class="btn" type="button" :disabled="pwBusy" @click="clearPasswordForm">清空</button>
                  <button class="btn btn-primary" type="submit" :disabled="pwBusy">
                    <Icon name="check" :size="15" />{{ pwBusy ? '提交中…' : '确认修改' }}
                  </button>
                </div>
              </form>
            </div>
          </section>

          <!-- ========== 阿里云 OSS ========== -->
          <section v-if="activeGroup === 'oss'" v-show="!reviewing">
            <div class="settings-section-head">
              <h3>阿里云 OSS</h3>
              <p>接入阿里云对象存储。填写 AccessKey、Bucket 与 Endpoint 即可，凭据加密保存在本机。</p>
            </div>

            <div class="oss-status">
              <div class="oss-status-line">
                <span class="hint">当前生效来源</span>
                <span class="chip" :class="ossInfo?.source === 'web' ? 'accent' : ''">{{ ossSourceLabel }}</span>
                <span class="hint" style="margin-left:auto">云存储组件</span>
                <span class="chip" :class="ossInfo?.sdkInstalled ? 'accent' : 'danger'">{{ ossInfo?.sdkInstalled ? '已安装' : '未安装' }}</span>
              </div>
              <div v-if="ossInfo?.effective" class="oss-effective">
                <Icon name="cloud" :size="15" />
                <span>{{ ossInfo.effective.mountPath }} → {{ ossInfo.effective.bucket }} @ {{ ossInfo.effective.domain || ossInfo.effective.endpoint }}</span>
              </div>
              <div v-for="m in allMounts" :key="m.path" class="oss-mount-row">
                <span class="chip" :class="m.available ? 'accent' : 'danger'">{{ m.available ? '在线' : '离线' }}</span>
                <span>{{ m.name }} · {{ m.path }} · {{ m.type }}</span>
                <span v-if="m.reason" class="hint">{{ m.reason }}</span>
              </div>
              <div v-if="ossInfo?.mountAdjusted" class="oss-warn">
                挂载路径 {{ ossInfo.mountAdjusted.requested }} 是本地存储的根目录，云存储已自动改挂到
                {{ ossInfo.mountAdjusted.effective }}，本地文件仍然可见。想换个位置，修改下方「网盘内挂载路径」即可。
              </div>
              <div v-if="ossInfo?.credentialsBroken" class="oss-warn">凭据无法解密（加密密钥可能已更换），请重新填写 AccessKey 后保存。</div>
              <div v-else-if="ossInfo?.incomplete" class="oss-warn">配置尚未填全，当前不会挂载云存储。</div>
              <div v-else-if="ossInfo?.configured && !ossInfo?.enabled" class="oss-warn">已保存网页配置草稿，当前未启用；打开下方开关并保存即可挂载。</div>
              <div v-if="ossInfo && !ossInfo.sdkInstalled" class="oss-warn">
                缺少阿里云存储组件。请安装完整版本后重启服务，否则这个存储空间会一直显示「离线」。
              </div>
            </div>

            <h4 class="settings-subhead">1 · 连接凭据</h4>
            <div class="settings-card">
              <SettingField :item="{ key: 'oss.enabled', label: '启用云存储挂载', type: 'boolean', onText: '已启用', offText: '已关闭', hint: '关闭后仅保存配置草稿，不改动当前网盘。' }"
                :model-value="oss.enabled" @update:model-value="v => oss.enabled = v" />
              <div class="field">
                <label for="oss-ak">AccessKey ID</label>
                <input id="oss-ak" v-model="oss.accessKeyId" class="input" autocomplete="off" spellcheck="false" placeholder="LTAI5t..." />
              </div>
              <div class="field">
                <label for="oss-sk">AccessKey Secret</label>
                <div class="secret-row">
                  <input id="oss-sk" v-model="oss.accessKeySecret" class="input" :type="ossSecretVisible ? 'text' : 'password'"
                    autocomplete="new-password" :placeholder="ossInfo?.settings?.hasAccessKeySecret ? '已保存，留空表示不修改' : '请输入'" />
                  <button class="btn btn-sm" type="button" :aria-label="ossSecretVisible ? '隐藏密钥' : '显示密钥'" @click="ossSecretVisible = !ossSecretVisible">
                    {{ ossSecretVisible ? '隐藏' : '显示' }}
                  </button>
                </div>
              </div>
              <div class="field">
                <label for="oss-bucket">Bucket 名称</label>
                <input id="oss-bucket" v-model="oss.bucket" class="input" spellcheck="false" placeholder="my-clouddrive" />
              </div>
              <div class="field">
                <label for="oss-endpoint">Endpoint 地域节点</label>
                <input id="oss-endpoint" v-model="oss.endpoint" class="input" spellcheck="false" placeholder="oss-cn-hangzhou.aliyuncs.com" />
                <span class="hint">必须与 Bucket 实际所在地域一致（在 OSS 控制台的 Bucket 概览页可以看到）。填错时 OSS 回的是 AccessDenied，看着很像密钥错误；填了自定义域名则会掩盖这个问题，一旦域名失效就会突然连不上。</span>
              </div>
            </div>

            <h4 class="settings-subhead">2 · 挂载与路径</h4>
            <div class="settings-card">
              <div class="field">
                <label for="oss-domain">自定义域名（可选）</label>
                <input id="oss-domain" v-model="oss.domain" class="input" spellcheck="false" placeholder="cdn.example.com" />
                <span class="hint">已绑定 Bucket 的 CNAME / CDN 域名。填写后读写与分享直链都走这个域名，留空则用上面的 Endpoint。只填主机名，不要带 <code>http://</code> 或路径。</span>
              </div>
              <div class="field">
                <label for="oss-prefix">根路径（可选）</label>
                <div class="root-row">
                  <input id="oss-prefix" v-model="oss.prefix" class="input" spellcheck="false" placeholder="留空 = 存储桶根目录" />
                  <button class="btn btn-sm" type="button" :disabled="!ossCanBrowse" @click="ossRootPicker = true">
                    <Icon name="folderOpen" :size="14" />浏览选择
                  </button>
                  <button v-if="oss.prefix" class="btn btn-sm" type="button" @click="oss.prefix = ''">清空</button>
                </div>
                <span class="hint">指定 Bucket 里的某个文件夹作为网盘根目录：网盘只显示该文件夹下的内容，上传也写进这里，桶里其余文件完全不受影响。留空表示直接用存储桶根目录。</span>
                <span v-if="!ossCanBrowse" class="hint">填好 Bucket、Endpoint 与 AccessKey ID 后，即可浏览桶里已有的文件夹。</span>
              </div>
              <div class="field">
                <label for="oss-mount">网盘内挂载路径</label>
                <input id="oss-mount" v-model="oss.mountPath" class="input" spellcheck="false" placeholder="/oss" />
                <span class="hint">云存储挂在本地的子路径下，侧边栏会同时显示「本地存储」和「阿里云存储」。默认 <code>/oss</code>；填 <code>/</code> 会自动改为 <code>/oss</code>，避免本地文件被云端遮住。</span>
              </div>
            </div>

            <h4 class="settings-subhead">3 · 更多选项</h4>
            <details class="adv-block" :open="ossAdvanced">
              <summary>
                <Icon name="settings" :size="15" />
                <span class="adv-title">高级参数</span>
                <span class="adv-count">Region · 临时凭据 · HTTPS</span>
                <Icon name="chevronDown" :size="15" class="adv-caret" />
              </summary>
              <div class="adv-body">
                <div class="field">
                  <label for="oss-region">Region（通常自动识别）</label>
                  <input id="oss-region" v-model="oss.region" class="input" spellcheck="false" placeholder="留空则根据 Endpoint 自动识别" />
                </div>
                <div class="field">
                  <label for="oss-sts">STS Token（可选）</label>
                  <input id="oss-sts" v-model="oss.securityToken" class="input" type="password" autocomplete="off"
                    :placeholder="ossInfo?.settings?.hasSecurityToken ? '已保存，留空表示不修改' : '使用临时凭据时填写'" />
                </div>
                <label class="oss-check"><input v-model="oss.secure" type="checkbox" /><span title="只影响下载、预览与直链生成；上传直传始终走 HTTPS（浏览器契约，无法用 HTTP）">下载与预览使用 HTTPS</span></label>
                <label class="oss-check" style="margin-top:10px"><input v-model="ossVerify" type="checkbox" /><span>保存前先验证连接</span></label>
              </div>
            </details>

            <div class="pw-actions oss-actions">
              <button class="btn" type="button" :disabled="busy || testing" @click="onTest">
                <Icon name="refresh" :size="15" />{{ testing ? '测试中…' : '测试连接' }}
              </button>
              <span v-if="ossTestMsg.text" class="hint test-result" :class="ossTestMsg.type">{{ ossTestMsg.text }}</span>
              <span v-else class="hint">测试会使用上方当前填写的内容，不需要先保存。</span>
              <button v-if="ossFix" class="btn btn-sm" type="button" :disabled="testing || busy" @click="applyOssFix">
                <Icon name="check" :size="14" />改用 {{ ossFix.endpoint }}
              </button>
            </div>

            <div v-if="ossInfo?.configured" class="settings-danger-zone">
              <div>
                <strong>移除网页配置</strong>
                <p class="hint">删除保存在本机的云存储配置，回退到安装时的配置。不会删除云端文件。</p>
              </div>
              <button class="btn btn-danger" type="button" :disabled="busy" @click="onRemoveOss">
                <Icon name="trash" :size="15" />{{ confirmingRemoveOss ? '确认移除？' : '移除配置' }}
              </button>
            </div>
          </section>

          <!-- ========== 其它云存储 ========== -->
          <section v-if="activeGroup === 'cos'" v-show="!reviewing">
            <CosPanel ref="cosRef" :active="activeGroup === 'cos'"
              @dirty="v => cosDirtyFlag = v" @changed="onProviderChanged" />
          </section>
          <section v-if="activeGroup === 'kodo'" v-show="!reviewing">
            <KodoPanel ref="kodoRef" :active="activeGroup === 'kodo'"
              @dirty="v => kodoDirtyFlag = v" @changed="onProviderChanged" />
          </section>
          <section v-if="activeGroup === 'uss'" v-show="!reviewing">
            <UssPanel ref="ussRef" :active="activeGroup === 'uss'"
              @dirty="v => ussDirtyFlag = v" @changed="onProviderChanged" />
          </section>

          <!-- ========== 系统：部署状态 / 备份 / 高级 ========== -->
          <section v-show="activeGroup === 'deployment'">
            <DeploymentPanel :active="activeGroup === 'deployment'" />
          </section>
          <section v-if="activeGroup === 'backup'">
            <BackupPanel @busy="backupBusy = $event" />
          </section>

          <section v-if="activeGroup === 'advanced'">
            <div class="settings-section-head"><h3>系统管理</h3><p>检查部署环境，备份或恢复站点数据。</p></div>
            <button v-for="s in SYSTEM" :key="s.id" class="sc-row" @click="selectGroup(s.id)">
              <Icon :name="s.id === 'backup' ? 'download' : 'shield'" /><div><strong>{{ s.title }}</strong></div>查看 ›
            </button>
          </section>
          <section v-if="visibleAdvanced.length" :key="activeGroup">
            <h4>更多设置</h4>
            <details v-for="g in visibleAdvanced" :key="g.id" class="adv-block">
              <summary>
                <Icon :name="g.icon" :size="15" />
                <span class="adv-title">{{ g.title }}</span>
                <span class="adv-count">{{ g.items.length }} 项</span>
                <Icon name="chevronDown" :size="15" class="adv-caret" />
              </summary>
              <div class="adv-body">
                <p v-if="g.hint" class="section-hint">{{ g.hint }}</p>
                <SettingField v-for="item in g.items" :key="item.key"
                  :item="item"
                  :model-value="values[item.key]"
                  :source-label="sourceText[data.sources?.[item.key]?.source] || ''"
                  :source-accent="data.sources?.[item.key]?.source === 'database'"
                  :reset="resetKeys.has(item.key)"
                  @update:model-value="v => values[item.key] = v"
                  @reset="markReset(item.key)" @undo-reset="undoReset(item.key)" />
              </div>
            </details>
          </section>
          <section v-if="activeGroup === 'advanced'">
            <details class="adv-block">
              <summary>
                <Icon name="info" :size="15" />
                <span class="adv-title">系统信息</span>
                <span class="adv-count">{{ (data.bootstrap || []).length }} 项</span>
                <Icon name="chevronDown" :size="15" class="adv-caret" />
              </summary>
              <div class="adv-body">
                <div v-for="b in data.bootstrap" :key="b.key" class="settings-bootstrap-row">
                  <span class="hint">{{ b.label }}</span>
                  <code>{{ b.value || '—' }}</code>
                </div>
                <div class="settings-info-card">
                  <Icon name="database" :size="16" />
                  <div>
                    <p>设置保存在本机数据库里，另有一份加密密钥文件。</p>
                    <p>通过「备份与恢复」下载的数据库可直接迁移。手动复制运行库时仍需保留原密钥。</p>
                  </div>
                </div>
              </div>
            </details>

            <div class="settings-danger-zone">
              <div>
                <strong>恢复默认</strong>
                <p class="hint">清除所有网页设置，回到安装时的默认值。云存储配置与文件数据不受影响。</p>
              </div>
              <button class="btn btn-danger" type="button" :disabled="busy" @click="onReset">
                <Icon name="refresh" :size="15" />{{ confirmingReset ? '确认恢复？' : '恢复默认' }}
              </button>
            </div>
          </section>
        </div>
      </div>
    </template>
    <div v-else class="oss-notice error">{{ notice.text || '设置加载失败' }} <button class="btn" @click="load">重试</button></div>
    <footer v-if="anyDirty && !loading" class="settings-savebar">
        <span class="sc-summary">{{ cloudDirty ? groupTitle(activeGroup) + ' 配置已修改' : '已修改 ' + changedKeys.length + ' 项 · ' + changedKeys.map(k => meta(k).label).join('、') }}</span>
        <button class="btn" :disabled="busy" @click="pendingPage = activeGroup; confirmLeave = true">撤销修改</button>
        <button class="btn btn-primary" :disabled="busy" @click="onSave">
          <Icon name="check" :size="15" />{{ busy ? '保存中…' : reviewing ? '确认保存' : newProvider ? '下一步' : '保存本页' }}
        </button>
    </footer>

    <RootPathPicker :open="ossRootPicker" provider="oss" :draft="ossPayload()" :initial="oss.prefix"
      @close="ossRootPicker = false" @select="onOssPickRoot" />
  </section>
</template>
