<script setup>
/**
 * Office 在线预览（ONLYOFFICE Document Server，只读）。
 *
 * 与站内其它预览器不同，编辑器脚本的地址来自服务端下发的动态配置，
 * 因此不能用静态 <script> 标签；这里按需注入 api.js 并缓存加载结果，
 * 地址在「站点设置 → Office 预览」修改后会自动重新加载。
 */
import { ref, onMounted, onBeforeUnmount } from 'vue'
import Icon from '../Icon.vue'
import { officeApi, downloadSingle } from '../../api/index.js'
import { toast, friendlyError } from '../../composables/useToast.js'

const props = defineProps({ item: { type: Object, required: true } })

const mountId = `oo-preview-${Math.random().toString(36).slice(2, 9)}`
const container = ref(null)
const state = ref('loading') // loading | ready | error
const errorMsg = ref('')
const warning = ref('')
// 非 ONLYOFFICE 引擎（kkFileView / 微软在线预览）直接用一个 iframe 承载整页，
// 不需要注入脚本，也不需要 Editor 实例。
const engine = ref('onlyoffice')
const iframeUrl = ref('')

let editor = null
let fallbackTimer = null
let disposed = false

/* 脚本加载器是模块级的：同一个 Document Server 只需加载一次 api.js。
 * 地址变化时移除旧脚本并重新加载，避免残留旧服务的 DocsAPI 全局对象。 */
let activeBase = ''
let pending = null

function loadDocsApi(apiUrl, base) {
  if (window.DocsAPI?.DocEditor && activeBase === base) return Promise.resolve()
  if (pending?.base === base) return pending.promise

  document.querySelectorAll('script[data-oo-api]').forEach(el => el.remove())
  window.DocsAPI = undefined
  activeBase = ''

  const promise = new Promise((resolve, reject) => {
    const script = document.createElement('script')
    script.src = apiUrl
    script.async = true
    script.dataset.ooApi = '1'
    let done = false
    const timer = setTimeout(() => {
      if (done) return
      done = true
      script.remove()
      reject(new Error('加载 Document Server 脚本超时，请检查地址与网络'))
    }, 15000)
    script.onload = () => {
      if (done) return
      done = true
      clearTimeout(timer)
      if (window.DocsAPI?.DocEditor) { activeBase = base; resolve() }
      else {
        script.remove()
        reject(new Error('脚本已加载但未暴露 DocsAPI，请确认地址指向 Document Server 根路径（不带 api.js）'))
      }
    }
    script.onerror = () => {
      if (done) return
      done = true
      clearTimeout(timer)
      script.remove()
      reject(new Error('无法加载 Document Server 脚本，请检查地址、网络连通性与浏览器控制台的 CSP 报错'))
    }
    document.head.appendChild(script)
  })
  pending = { base, promise }
  const clear = () => { if (pending?.promise === promise) pending = null }
  promise.then(clear, clear)
  return promise
}

function describeEditorError(event) {
  const data = event?.data || {}
  const code = data.errorCode
  const known = {
    '-1': '编辑器内部未知错误',
    '-2': '文档加载失败：Document Server 无法下载源文件',
    '-3': '保存失败（只读预览下通常不会出现）',
    '-4': '下载文件失败',
    '-5': '编辑器内部错误',
    '-6': '文件上传失败',
    '-7': '文件格式转换失败'
  }
  const text = data.errorDescription || known[String(code)] || '编辑器未能打开文档'
  return `${text}${code != null ? `（错误代码 ${code}）` : ''}`
}

function destroyEditor() {
  clearTimeout(fallbackTimer)
  fallbackTimer = null
  try { editor?.destroyEditor?.() } catch { /* 编辑器可能尚未初始化完成 */ }
  editor = null
  if (container.value) container.value.innerHTML = ''
  iframeUrl.value = ''
}

/** iframe 引擎的完成信号：内容已呈现（内部可能仍在排版，属正常）。 */
function onIframeLoad() {
  if (disposed) return
  clearTimeout(fallbackTimer)
  fallbackTimer = null
  state.value = 'ready'
}

function fail(message) {
  state.value = 'error'
  errorMsg.value = message
  destroyEditor()
}

async function init() {
  destroyEditor()
  state.value = 'loading'
  errorMsg.value = ''
  warning.value = ''
  iframeUrl.value = ''
  try {
    const data = await officeApi.config(props.item.path)
    if (disposed) return
    warning.value = data.warning || ''
    engine.value = data.engine || 'onlyoffice'

    // kkFileView / 微软在线预览：服务端直接给出可嵌入的整页地址，前端只负责套 iframe。
    // 跨源 iframe 无法读取内部状态，只能以 onload 作为「已呈现」的信号。
    if (engine.value !== 'onlyoffice') {
      if (!data.previewUrl) throw new Error('文档服务没有返回预览地址')
      iframeUrl.value = data.previewUrl
      fallbackTimer = setTimeout(() => {
        if (!disposed && state.value === 'loading') {
          fail('文档服务在 45 秒内没有完成加载。请确认地址可访问、允许被 iframe 嵌入，且能拉取本站的临时直链。')
        }
      }, 45000)
      return
    }

    await loadDocsApi(data.apiUrl, data.serverUrl)
    if (disposed || !container.value) return

    const config = data.config
    config.events = {
      onDocumentReady: () => { if (!disposed) state.value = 'ready' },
      onError: event => { if (!disposed) fail(describeEditorError(event)) }
    }
    editor = new window.DocsAPI.DocEditor(mountId, config)
    // 兜底：DS 拉不到源文件时可能既不 ready 也不报错，30 秒后给出可操作的提示
    fallbackTimer = setTimeout(() => {
      if (!disposed && state.value === 'loading') {
        fail('编辑器长时间未就绪。通常是 Document Server 无法访问本站文件，请检查「站点设置 → Office 预览 → 本站对外访问地址」。')
      }
    }, 30000)
  } catch (err) {
    // 这里抛出的多是原生 Error（脚本 15 秒超时、脚本加载成功但没暴露 DocsAPI、
    // 被 CSP 拦截或网络不可达），它们没有 code 字段。friendlyError 遇到无 code 的
    // 异常会归为 UNKNOWN 并强制套用「操作失败，请稍后重试」，恰好把唯一有用的线索
    // 抹掉，用户只能看到一句无从下手的话。有业务 code 时仍走统一映射，其余直接展示
    // 原始 message。
    const message = err?.code && err.code !== 'UNKNOWN'
      ? friendlyError(err)
      : (err?.message || friendlyError(err))
    console.error('[CloudDrive] Office 预览初始化失败', err)
    if (!disposed) fail(message)
  }
}

function retry() { init() }
function download() {
  downloadSingle(props.item.path).catch(e => toast.error(friendlyError(e)))
}

onMounted(init)
onBeforeUnmount(() => { disposed = true; destroyEditor() })
</script>

<template>
  <div class="office-preview">
    <div v-if="warning" class="office-warn">
      <Icon name="info" :size="16" />
      <span>{{ warning }}</span>
    </div>

    <div v-show="!iframeUrl" :id="mountId" ref="container" class="office-frame" />
    <iframe
      v-if="iframeUrl"
      class="office-frame office-iframe"
      :src="iframeUrl"
      :title="item.name"
      referrerpolicy="no-referrer"
      allow="fullscreen"
      @load="onIframeLoad"
    />

    <div v-if="state === 'loading'" class="office-state">
      <div class="spinner" />
      <strong>正在连接文档服务…</strong>
      <span class="hint">首次加载需要下载编辑器资源，请稍候</span>
    </div>

    <div v-else-if="state === 'error'" class="office-state office-error">
      <Icon name="document" :size="46" />
      <strong>Office 预览未能打开</strong>
      <span class="office-error-msg">{{ errorMsg }}</span>
      <ul class="office-tips">
        <li v-if="engine === 'onlyoffice'">确认「站点设置 → Office 预览」里的 Document Server 地址正确，并先点「测试连接」。</li>
        <li v-else>确认所选文档服务地址可访问，且允许被其它站点用 iframe 嵌入（未被 X-Frame-Options 拒绝）。</li>
        <li>确认「本站对外访问地址」是文档服务能访问到的公网地址，不能是 localhost 或内网 IP。</li>
        <li>位于加密目录的文件需先在网盘中解锁；文件过大或格式不受支持时也会失败。</li>
      </ul>
      <div class="office-actions">
        <button class="btn btn-primary" type="button" @click="retry"><Icon name="refresh" :size="15" />重试</button>
        <button class="btn" type="button" @click="download"><Icon name="download" :size="15" />下载文件</button>
      </div>
    </div>
  </div>
</template>
