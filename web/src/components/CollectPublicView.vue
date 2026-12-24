<script setup>
/**
 * CollectPublicView —— 免登录的收集访客页（/c/<id>）。
 * 凭链接（可选访问码）匿名上传文件到管理员指定的目录；看不到目录里已有的其他文件，
 * 保证「收集口」只进不出，避免被当成目录探测工具。
 */
import { ref, reactive, computed, onMounted, nextTick } from 'vue'
import Icon from './Icon.vue'
import FileTypeIcon from './FileTypeIcon.vue'
import { publicCollectApi, uploadToCollect } from '../api/index.js'
import { formatBytes } from '../utils/fileEntries.js'

const props = defineProps({ collectId: { type: String, required: true } })

const meta = ref(null)
const loading = ref(true)
const fatal = ref('')

const code = ref('')
const codeError = ref('')
const verifying = ref(false)

const note = ref('')
const queue = reactive([])
const dragging = ref(false)
const fileInput = ref(null)
const busy = ref(false)
const doneCount = ref(0)
/** 正在上传的批次：全部结束后统一提示，避免每传完一个就弹一次 */
const batchTotal = ref(0)

const needCode = computed(() => !!meta.value?.requireCode && !meta.value?.verified)
const maxBytes = computed(() => Number(meta.value?.maxSize) || 0)
const pendingCount = computed(() => queue.filter(t => t.status === 'pending' || t.status === 'error').length)
const pendingBytes = computed(() => queue
  .filter(t => t.status === 'pending' || t.status === 'error')
  .reduce((n, t) => n + (Number(t.size) || 0), 0))
const uploading = computed(() => queue.some(t => t.status === 'uploading'))

async function load() {
  loading.value = true
  try {
    meta.value = await publicCollectApi.get(props.collectId)
  } catch (err) {
    fatal.value = err.message || '收集链接不存在或已失效'
  } finally {
    loading.value = false
  }
}
onMounted(load)

async function submitCode() {
  if (!code.value.trim()) { codeError.value = '请输入访问码'; return }
  verifying.value = true
  codeError.value = ''
  try {
    meta.value = await publicCollectApi.verify(props.collectId, code.value.trim())
    code.value = ''
  } catch (err) {
    codeError.value = err.message || '访问码不正确'
  } finally {
    verifying.value = false
  }
}

function pick() { fileInput.value?.click() }

function onPick(e) {
  addFiles(Array.from(e.target.files || []))
  e.target.value = ''
}

function onDrop(e) {
  dragging.value = false
  addFiles(Array.from(e.dataTransfer?.files || []))
}

function addFiles(files) {
  if (!files.length) return
  for (const file of files) {
    // 体积超限在这里就挡掉，避免白传一遍才报错
    if (maxBytes.value && file.size > maxBytes.value) {
      queue.push({
        id: `${Date.now()}-${Math.random()}`, name: file.name, size: file.size,
        status: 'error', progress: 0, error: `超过单文件上限 ${formatBytes(maxBytes.value)}`, file: null
      })
      continue
    }
    queue.push({ id: `${Date.now()}-${Math.random()}`, name: file.name, size: file.size, status: 'pending', progress: 0, error: '', file })
  }
}

async function startUpload() {
  if (busy.value || needCode.value) return
  const targets = queue.filter(t => (t.status === 'pending' || t.status === 'error') && t.file)
  if (!targets.length) return
  busy.value = true
  batchTotal.value = targets.length
  doneCount.value = 0
  for (const task of targets) {
    task.status = 'uploading'
    task.progress = 0
    task.error = ''
    try {
      await uploadToCollect(props.collectId, task.file, {
        note: note.value.trim(),
        onProgress: p => { task.progress = p }
      })
      task.status = 'done'
      task.progress = 1
      doneCount.value++
    } catch (err) {
      task.status = 'error'
      task.error = err?.message || '上传失败'
      // 访问码被撤销或过期：停止后续上传，退回验证界面
      if (err?.status === 401) {
        meta.value = { ...meta.value, verified: false }
        break
      }
    }
  }
  busy.value = false
  if (doneCount.value) {
    queue.splice(0, queue.length, ...queue.filter(t => t.status !== 'done'))
    await nextTick()
  }
}

function removeTask(task) {
  if (task.status === 'uploading') return
  const i = queue.indexOf(task)
  if (i >= 0) queue.splice(i, 1)
}

function clearQueue() {
  if (uploading.value) return
  queue.splice(0, queue.length)
}

function resetBatch() {
  queue.splice(0, queue.length)
  note.value = ''
  doneCount.value = 0
  batchTotal.value = 0
}
</script>

<template>
  <div class="public-page collect-public">
    <header class="public-topbar">
      <div class="public-brand"><Icon name="cloud" :size="20" /><span>CloudDrive</span></div>
      <span class="public-tag">文件收集</span>
    </header>

    <main class="public-main">
      <div v-if="loading" class="public-card public-loading">
        <div class="spinner" /><span>正在打开收集页…</span>
      </div>

      <div v-else-if="fatal" class="public-card public-empty">
        <div class="public-empty-icon"><Icon name="inbox" :size="34" /></div>
        <h1>收集链接不可用</h1>
        <p>{{ fatal }}</p>
        <p class="hint">若链接来自他人，请联系对方确认收集是否已暂停、过期或删除。</p>
      </div>

      <!-- 访问码 -->
      <div v-else-if="needCode" class="public-card public-code-card collect-code-card">
        <div class="public-file-head">
          <span class="collect-public-icon"><Icon name="inbox" :size="24" /></span>
          <div class="public-file-meta">
            <h1 :title="meta.name">{{ meta.name }}</h1>
            <div class="collect-badges">
              <span class="collect-badge"><Icon name="clock" :size="12" />{{ meta.expireLabel }}</span>
              <span class="collect-badge"><Icon name="document" :size="12" />单文件 ≤ {{ meta.maxSizeLabel }}</span>
            </div>
          </div>
        </div>

        <p v-if="meta.description" class="collect-public-desc">{{ meta.description }}</p>

        <div class="collect-code-box">
          <p class="collect-code-label"><Icon name="lock" :size="13" />本次提交需要访问码</p>
          <div class="public-code-row">
            <input id="cd-collect-code" v-model="code" class="public-code-input" maxlength="8"
                   placeholder="访问码" autocomplete="off" autofocus
                   @focus="$event.target.select()" @keyup.enter="submitCode" />
            <button class="btn btn-primary" :disabled="verifying" @click="submitCode">
              <span v-if="verifying" class="spinner" />{{ verifying ? '验证中…' : '进入' }}
            </button>
          </div>
          <p v-if="codeError" class="public-error">{{ codeError }}</p>
          <p class="hint">访问码由发起者提供，为 2~8 位字母或数字，不区分大小写。</p>
        </div>
      </div>

      <!-- 上传 -->
      <div v-else class="public-card collect-upload-card">
        <div class="public-file-head">
          <span class="collect-public-icon"><Icon name="inbox" :size="24" /></span>
          <div class="public-file-meta">
            <h1 :title="meta.name">{{ meta.name }}</h1>
            <div class="collect-badges">
              <span class="collect-badge"><Icon name="clock" :size="12" />{{ meta.expireLabel }}</span>
              <span class="collect-badge"><Icon name="document" :size="12" />单文件 ≤ {{ meta.maxSizeLabel }}</span>
            </div>
          </div>
        </div>

        <p v-if="meta.description" class="collect-public-desc">{{ meta.description }}</p>

        <div v-if="doneCount && !queue.length" class="collect-done">
          <Icon name="checkCircle" :size="22" />
          <div>
            <strong>已提交 {{ doneCount }} 个文件</strong>
            <span>文件已存入对方的收集目录，你仍可以继续提交其它文件。</span>
          </div>
          <button class="btn btn-sm" @click="resetBatch">继续提交</button>
        </div>

        <template v-else>
          <div class="collect-drop" :class="{ dragging, disabled: busy }"
               @click="!busy && pick()"
               @dragover.prevent="dragging = true"
               @dragleave.prevent="dragging = false"
               @drop.prevent="onDrop">
            <span class="collect-drop-icon"><Icon name="cloudUpload" :size="26" /></span>
            <strong>拖拽文件到此处，或点击选择</strong>
            <span class="collect-drop-hint">支持一次选择多个文件，单个不超过 {{ meta.maxSizeLabel }}</span>
            <input ref="fileInput" type="file" multiple hidden @change="onPick" />
          </div>

          <div v-if="queue.length" class="collect-queue">
            <div class="collect-queue-head">
              <span class="collect-queue-title">待提交 <b>{{ pendingCount }}</b> 个文件</span>
              <span class="collect-queue-total">{{ formatBytes(pendingBytes) }}</span>
              <button v-if="!busy" class="collect-clear" @click="clearQueue">清空</button>
            </div>
            <div v-for="t in queue" :key="t.id" class="collect-queue-row" :class="t.status">
              <FileTypeIcon :kind="'file'" :name="t.name" :is-dir="false" :size="22" />
              <div class="collect-queue-main">
                <span class="collect-queue-name" :title="t.name">{{ t.name }}</span>
                <div v-if="t.status === 'uploading' || t.status === 'done'" class="collect-queue-bar">
                  <i :style="{ width: `${Math.round(t.progress * 100)}%` }" />
                </div>
                <span class="collect-queue-sub">
                  {{ t.status === 'error'
                    ? t.error
                    : `${formatBytes(t.size)} · ${t.status === 'done' ? '已提交' : t.status === 'uploading' ? `${Math.round(t.progress * 100)}%` : '待提交'}` }}
                </span>
              </div>
              <span v-if="t.status === 'done'" class="collect-queue-ok"><Icon name="checkCircle" :size="16" /></span>
              <span v-else-if="t.status === 'uploading'" class="spinner collect-queue-spin" />
              <button v-else class="share-icon-mini" title="移除" aria-label="移除" @click="removeTask(t)">
                <Icon name="close" :size="14" />
              </button>
            </div>
          </div>

          <div class="field collect-note">
            <label for="collect-note">留言<span class="field-tag">可选</span></label>
            <input id="collect-note" v-model="note" class="input" maxlength="200"
                   placeholder="例如：张三 · 市场部，方便对方识别" />
          </div>

          <button class="btn btn-primary collect-submit" :disabled="busy || !pendingCount" @click="startUpload">
            <span v-if="busy" class="spinner" />{{ busy ? '正在上传…' : (pendingCount ? `提交 ${pendingCount} 个文件` : '请选择文件') }}
          </button>
        </template>

        <p class="collect-privacy">
          <Icon name="shield" :size="13" />
          提交的文件直接存入发起者的私有存储，本页仅用于上传，不提供浏览与下载。
        </p>
      </div>
    </main>

    <footer class="public-footer">
      <span>由 CloudDrive 提供 · 你的私人文件空间</span>
    </footer>
  </div>
</template>
