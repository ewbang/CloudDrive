<script setup>
/**
 * ShareEditDialog —— 编辑单条分享记录的对话框。
 * 改提取码、改有效期（永久 / 天数 / 具体日期）、暂停或启用；
 * 与「创建分享」(ShareDialog) 分离，复用 shareRecordsApi.update 提交。
 */
import { ref, reactive, computed, watch } from 'vue'
import Modal from './Modal.vue'
import Icon from './Icon.vue'
import { shareRecordsApi } from '../api/index.js'
import { toast, friendlyError } from '../composables/useToast.js'
import { formatDateTime, formatDay, localDayString } from '../utils/datetime.js'

const props = defineProps({ open: Boolean, row: Object })
const emit = defineEmits(['close', 'saved'])

const PRESETS = [
  { key: 'forever', label: '永久有效' },
  { key: '7', label: '7 天', days: 7 },
  { key: '30', label: '30 天', days: 30 },
  { key: '1', label: '1 天', days: 1 },
  { key: 'date', label: '自定义' }
]
const CODE_ALPHABET = '23456789abcdefghjkmnpqrstuvwxyz'

const form = reactive({ requireCode: true, code: '', expire: 'forever', date: '' })
const busy = ref(false)
const error = ref('')
let initial = null

const today = computed(() => localDayString(Date.now() + 86400000))

function randomCode() {
  const bytes = crypto.getRandomValues(new Uint8Array(4))
  return [...bytes].map(b => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('')
}

function init(row) {
  if (!row) return
  form.requireCode = row.requireCode
  form.code = row.code
  if (row.expireMode === 'date' && row.expiresAt) {
    form.expire = 'date'
    form.date = formatDay(row.expiresAt)
  } else if (row.expireMode === 'days' && row.expireDays) {
    form.expire = PRESETS.some(p => p.key === String(row.expireDays)) ? String(row.expireDays) : 'date'
    form.date = row.expiresAt ? formatDay(row.expiresAt) : ''
  } else {
    form.expire = 'forever'
    form.date = ''
  }
  initial = { requireCode: form.requireCode, code: form.code, expire: form.expire, date: form.date }
  error.value = ''
}
watch(() => [props.open, props.row?.id], () => { if (props.open) init(props.row) }, { immediate: true })

const changed = computed(() => initial && (
  form.requireCode !== initial.requireCode || form.code !== initial.code ||
  form.expire !== initial.expire || form.date !== initial.date
))

async function save() {
  if (!props.row) return
  if (form.expire === 'date' && !form.date) { error.value = '请选择到期日期'; return }
  const patch = {}
  if (form.requireCode !== initial.requireCode || form.code !== initial.code) {
    patch.requireCode = form.requireCode
    patch.code = form.requireCode ? form.code.trim() || undefined : undefined
  }
  if (form.expire !== initial.expire || form.date !== initial.date) {
    const preset = PRESETS.find(p => p.key === form.expire)
    patch.expireMode = form.expire === 'forever' ? 'forever' : form.expire === 'date' ? 'date' : 'days'
    patch.expireDays = preset?.days || null
    if (form.expire === 'date') patch.expireDate = form.date
  }
  if (!Object.keys(patch).length) { emit('close'); return }
  busy.value = true
  error.value = ''
  try {
    await shareRecordsApi.update(props.row.id, patch)
    toast.success('分享已更新')
    emit('saved')
    emit('close')
  } catch (err) { error.value = friendlyError(err) }
  finally { busy.value = false }
}

async function restoreShare() {
  busy.value = true
  error.value = ''
  try {
    await shareRecordsApi.update(props.row.id, { disabled: false })
    toast.success('分享已恢复')
    emit('saved')
    emit('close')
  } catch (err) { error.value = friendlyError(err) }
  finally { busy.value = false }
}

async function copy(text) {
  try { await navigator.clipboard.writeText(text); toast.success('已复制到剪贴板') }
  catch { toast.warn('复制失败，请手动选择文本') }
}

/** 链接形如 /s/<id>?pwd=<提取码>；改码后地址栏里的 pwd 要跟着变，否则复制出去还是旧码。 */
const shareUrl = computed(() => {
  if (!props.row) return ''
  const base = String(props.row.url || props.row.urlPlain || '').split('?')[0]
  return form.requireCode && form.code ? `${base}?pwd=${encodeURIComponent(form.code.trim())}` : base
})

const shareText = computed(() => {
  if (!props.row) return ''
  return form.requireCode ? `链接: ${shareUrl.value} 提取码: ${form.code}` : `链接: ${shareUrl.value}`
})
</script>

<template>
  <Modal :open="open" :title="`修改分享 · ${row?.name || ''}`" icon="edit" @close="emit('close')">
    <template v-if="row">
      <div class="share-edit-meta">
        <span class="chip" :class="row.status === 'active' ? 'success' : 'danger'">
          {{ row.status === 'active' ? '分享中' : row.status === 'expired' ? '已过期' : '已取消' }}
        </span>
        <span class="hint">浏览 {{ row.views }} 次 · 创建于 {{ formatDateTime(row.createdAt) }}</span>
      </div>

      <div class="share-link-box">
        <Icon name="link" :size="15" />
        <span class="share-link-text">{{ shareUrl }}</span>
        <button class="btn btn-sm" @click="copy(shareText)"><Icon name="copy" :size="14" />复制</button>
      </div>

      <div class="field">
        <label>提取码</label>
        <div class="share-code-row">
          <input v-model="form.code" class="input" maxlength="8" :disabled="!form.requireCode"
                 placeholder="2 ~ 8 位字母或数字"
                 @input="form.code = form.code.replace(/[^A-Za-z0-9]/g, '')">
          <button class="btn" :disabled="!form.requireCode" title="随机生成" @click="form.code = randomCode()">
            <Icon name="refresh" :size="15" />随机
          </button>
        </div>
        <label class="share-inline-check">
          <input v-model="form.requireCode" type="checkbox">
          <span>需要提取码（关闭后凭链接即可下载）</span>
        </label>
        <p class="hint" style="margin:6px 0 0">提取码会拼进链接的 <code>?pwd=</code> 里，改码后请把新链接重新发给对方。</p>
      </div>

      <div class="field">
        <label>有效期</label>
        <div class="share-preset-row">
          <button v-for="p in PRESETS" :key="p.key" class="share-chip" :class="{ active: form.expire === p.key }"
                  @click="form.expire = p.key">{{ p.label }}</button>
        </div>
        <input v-if="form.expire === 'date'" v-model="form.date" class="input" type="date" :min="today">
        <p v-if="form.expire !== 'forever'" class="hint">保存后从当前时间重新计算有效期。</p>
      </div>

      <p v-if="error" class="share-error">{{ error }}</p>

      <div v-if="row.status === 'disabled'" class="share-restore">
        <span>这条分享已被取消，链接当前无法访问。</span>
        <button class="btn btn-sm" :disabled="busy" @click="restoreShare"><Icon name="unlock" :size="14" />恢复分享</button>
      </div>
    </template>

    <template #footer>
      <button class="btn" @click="emit('close')">关闭</button>
      <button class="btn btn-primary" :disabled="busy || !changed" @click="save">
        <span v-if="busy" class="spinner" /><Icon v-else name="check" :size="15" />保存修改
      </button>
    </template>
  </Modal>
</template>
