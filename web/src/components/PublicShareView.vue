<script setup>
/**
 * PublicShareView —— 免登录的分享访客页（/s/<id>）。
 * 用提取码换取一个访问 Cookie 后浏览目录、预览与下载；不暴露真实存储路径，
 * 不提供任何写操作，把「接收方」的交互收敛到最小。
 */
import { ref, reactive, computed, onMounted, watch } from 'vue'
import Icon from './Icon.vue'
import FileTypeIcon from './FileTypeIcon.vue'
import { publicShareApi } from '../api/index.js'
import { formatBytes } from '../utils/fileEntries.js'
import { formatDateTime } from '../utils/datetime.js'

const props = defineProps({ shareId: { type: String, required: true } })

const meta = ref(null)
const error = ref('')
const loading = ref(true)
const code = ref('')
const busy = ref(false)
const codeError = ref('')
const dir = reactive({ relative: '', entries: [], loading: false, error: '' })

/** 百度网盘式的 ?pwd= 参数：打开链接就自动填充并验证，不用再手敲一遍。 */
const PWD = (() => {
  try { return (new URLSearchParams(window.location.search).get('pwd') || '').trim() } catch { return '' }
})()
const autoVerifying = ref(false)
/** 提取码是从链接里带出来的，失效时提示要区别于「手输错误」 */
const codeFromLink = ref(false)

const verified = computed(() => !!meta.value?.verified)
const needCode = computed(() => !!meta.value?.requireCode && !verified.value)

/**
 * 分享根目录下的相对路径 → 下载地址（路径编码交给后端校验，越界会 403）。
 *
 * 带 direct=1：云存储挂载会 302 到签名直链，文件字节直接从 CDN 出，不占本站带宽；
 * 本地存储拿不到直链，后端 presignedUrl 返回 null 后自动回落中继，行为不变。
 * 文件夹打包（zipUrl）必须由服务端实时压缩，不能直连。
 */
function rawUrl(rel = '') {
  const qs = rel
    ? `?path=${encodeURIComponent(rel)}&direct=1&download=1`
    : '?direct=1&download=1'
  return `/s/${props.shareId}/raw${qs}`
}
function zipUrl(rel = '') {
  return `/s/${props.shareId}/zip${rel ? `?path=${encodeURIComponent(rel)}` : ''}`
}
function download(rel) {
  const a = document.createElement('a')
  a.href = rawUrl(rel)
  document.body.appendChild(a); a.click(); a.remove()
}
function downloadAll() {
  const a = document.createElement('a')
  a.href = zipUrl(dir.relative)
  document.body.appendChild(a); a.click(); a.remove()
}

async function loadMeta() {
  loading.value = true
  error.value = ''
  try {
    meta.value = await publicShareApi.get(props.shareId)
    if (meta.value.verified) {
      if (meta.value.isDir) await loadDir('')
      return
    }
    if (meta.value.requireCode && PWD) await autoFill()
  } catch (err) {
    error.value = err.message || '分享链接不存在或已失效'
  } finally { loading.value = false }
}

/** 链接自带提取码：直接验证，失败则停在提取码页并说明原因。 */
async function autoFill() {
  code.value = PWD
  codeFromLink.value = true
  autoVerifying.value = true
  codeError.value = ''
  try {
    meta.value = await publicShareApi.verify(props.shareId, PWD)
    if (meta.value.isDir) await loadDir('')
  } catch (err) {
    const msg = err.message || ''
    codeError.value = /次数过多|稍后|十分钟/.test(msg)
      ? msg
      : '链接里的提取码已失效'
  } finally { autoVerifying.value = false }
}

async function submitCode() {
  if (!code.value.trim()) { codeError.value = '请输入提取码'; return }
  busy.value = true
  codeError.value = ''
  try {
    const used = code.value.trim()
    meta.value = await publicShareApi.verify(props.shareId, used)
    codeFromLink.value = false
    // 手动输入成功后把提取码写回地址栏：此时复制链接同样可以自动填充
    syncUrl(used)
    if (meta.value.isDir) await loadDir('')
  } catch (err) { codeError.value = err.message || '提取码不正确' }
  finally { busy.value = false }
}

function syncUrl(value) {
  try {
    const u = new URL(window.location.href)
    if (value) u.searchParams.set('pwd', value)
    else u.searchParams.delete('pwd')
    window.history.replaceState(null, '', `${u.pathname}${u.search}${u.hash}`)
  } catch { /* 地址栏不可写时忽略 */ }
}

async function loadDir(rel) {
  dir.loading = true
  dir.error = ''
  try {
    const data = await publicShareApi.list(props.shareId, rel)
    dir.relative = data.relative
    dir.entries = data.entries
  } catch (err) { dir.error = err.message || '文件夹读取失败，请稍后重试' }
  finally { dir.loading = false }
}

const crumbs = computed(() => {
  const out = [{ name: meta.value?.name || '分享', rel: '' }]
  let cur = ''
  for (const seg of String(dir.relative || '').split('/').filter(Boolean)) {
    cur += (cur ? '/' : '') + seg
    out.push({ name: seg, rel: cur })
  }
  return out
})

function enter(entry) {
  if (entry.isDir) loadDir(entry.path)
}

watch(() => props.shareId, loadMeta)
onMounted(loadMeta)

const sortedEntries = computed(() => {
  const list = [...(dir.entries || [])]
  return list.sort((a, b) => (a.isDir === b.isDir ? a.name.localeCompare(b.name, 'zh-CN', { numeric: true }) : a.isDir ? -1 : 1))
})
</script>

<template>
  <div class="public-shell">
    <header class="public-topbar">
      <div class="public-brand"><Icon name="cloud" :size="20" /><span>CloudDrive</span></div>
      <span class="public-tag">文件分享</span>
    </header>

    <main class="public-main">
      <div v-if="loading || autoVerifying" class="public-card public-loading">
        <div class="spinner" /><span>{{ autoVerifying ? '正在验证链接里的提取码…' : '正在打开分享…' }}</span>
      </div>

      <div v-else-if="error" class="public-card public-empty">
        <div class="public-empty-icon"><Icon name="share" :size="34" /></div>
        <h1>分享链接不可用</h1>
        <p>{{ error }}</p>
        <p class="hint">若链接来自他人，请联系分享者确认分享是否已取消或到期。</p>
      </div>

      <!-- 提取码 -->
      <div v-else-if="needCode" class="public-card public-code-card">
        <div class="public-file-head">
          <FileTypeIcon :kind="meta.isDir ? 'folder' : meta.kind" :name="meta.name" :is-dir="meta.isDir" :size="52" />
          <div class="public-file-meta">
            <h1 :title="meta.name">{{ meta.name }}</h1>
            <p>
              <span>{{ meta.isDir ? '文件夹' : formatBytes(meta.size) }}</span>
              <span>·</span>
              <span>{{ meta.expireLabel }}</span>
            </p>
          </div>
        </div>
        <div class="public-code-form">
          <label for="cd-share-code">请输入提取码</label>
          <div class="public-code-row">
            <input id="cd-share-code" v-model="code" class="public-code-input" maxlength="8"
                   placeholder="提取码" autocomplete="off" autofocus
                   @focus="$event.target.select()" @input="codeFromLink = false" @keyup.enter="submitCode">
            <button class="btn btn-primary" :disabled="busy" @click="submitCode">
              <span v-if="busy" class="spinner" />{{ busy ? '验证中…' : '提取文件' }}
            </button>
          </div>
          <p v-if="codeError" class="public-error">{{ codeError }}</p>
          <p class="hint">
            {{ codeFromLink ? '链接中的提取码已失效，可能已被分享者修改，请向对方获取最新的提取码。' : '提取码由分享者单独提供，为 4~8 位字母或数字，不区分大小写。' }}
          </p>
        </div>
      </div>

      <!-- 已验证 -->
      <div v-else class="public-card public-file-card">
        <div class="public-file-head">
          <FileTypeIcon :kind="meta.isDir ? 'folder' : meta.kind" :name="meta.name" :is-dir="meta.isDir" :size="52" />
          <div class="public-file-meta">
            <h1 :title="meta.name">{{ meta.name }}</h1>
            <p>
              <span v-if="!meta.isDir">{{ formatBytes(meta.size) }}</span>
              <span v-else>文件夹</span>
              <span>·</span>
              <span>分享于 {{ formatDateTime(meta.createdAt) }}</span>
              <span>·</span>
              <span>{{ meta.expireLabel }}</span>
            </p>
          </div>
          <button v-if="!meta.isDir" class="btn btn-primary public-download-btn" @click="download('')">
            <Icon name="download" :size="16" />下载文件
          </button>
          <button v-else class="btn btn-primary public-download-btn" @click="downloadAll">
            <Icon name="download" :size="16" />打包下载
          </button>
        </div>

        <template v-if="meta.isDir">
          <div v-if="dir.relative" class="public-crumbs">
            <button v-for="(c, i) in crumbs" :key="c.rel" class="public-crumb"
                    :class="{ current: i === crumbs.length - 1 }" @click="loadDir(c.rel)">{{ c.name }}</button>
          </div>
          <div v-if="dir.loading" class="loading-state" style="padding:30px"><div class="spinner" /></div>
          <div v-else-if="dir.error" class="hint" style="color:var(--danger);padding:10px 0">{{ dir.error }}</div>
          <div v-else class="public-list">
            <button v-for="e in sortedEntries" :key="e.path" class="public-row"
                    :class="{ dir: e.isDir }" @click="e.isDir ? enter(e) : download(e.path)">
              <FileTypeIcon :kind="e.isDir ? 'folder' : e.kind" :name="e.name" :is-dir="e.isDir" :size="30" />
              <span class="public-row-name" :title="e.name">{{ e.name }}</span>
              <span class="public-row-size">{{ e.isDir ? '' : formatBytes(e.size) }}</span>
              <Icon :name="e.isDir ? 'chevronRight' : 'download'" :size="15" class="public-row-icon" />
            </button>
            <p v-if="!sortedEntries.length" class="hint" style="padding:18px 4px">此文件夹暂无内容。</p>
          </div>
          <p class="hint" style="margin-top:12px">点击文件即可下载，点击文件夹继续浏览；右上角可打包下载当前目录。</p>
        </template>

        <p v-else class="public-note">
          <Icon name="info" :size="14" /> 请仅在获得分享者授权的前提下使用这些文件；继续下载即表示您已确认拥有相应权限。
        </p>
      </div>
    </main>

    <footer class="public-footer">
      <span>由 CloudDrive 提供 · 你的私人文件空间</span>
    </footer>
  </div>
</template>
