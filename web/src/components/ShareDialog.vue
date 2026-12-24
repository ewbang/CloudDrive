<script setup>
/**
 * 「分享链接」对话框：创建一条可管理的 /s/<id> 分享记录。
 * 只做分享记录一件事——直链 / CDN 直链等「拿到地址直接下载」的能力统一放在
 * 文件右键的「获取下载链接」里，避免一个弹窗混着两套完全不同的授权模型。
 */
import { ref, reactive, computed, watch } from 'vue'
import Modal from './Modal.vue'
import Icon from './Icon.vue'
import { shareApi, shareRecordsApi } from '../api/index.js'
import { toast, friendlyError } from '../composables/useToast.js'
import { formatDateTime, localDayString } from '../utils/datetime.js'

const props = defineProps({ open: Boolean, item: Object })
const emit = defineEmits(['close', 'created'])

const busy = ref(false)
const error = ref('')
const created = ref(null)
const qrData = ref('')

const form = reactive({ requireCode: true, code: '', expire: 'forever', date: '' })

const PRESETS = [
  { key: 'forever', label: '永久有效' },
  { key: '7', label: '7 天', days: 7 },
  { key: '30', label: '30 天', days: 30 },
  { key: '1', label: '1 天', days: 1 },
  { key: 'date', label: '自定义' }
]

const CODE_ALPHABET = '23456789abcdefghjkmnpqrstuvwxyz'
function randomCode() {
  const bytes = crypto.getRandomValues(new Uint8Array(4))
  return [...bytes].map(b => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('')
}

function reset() {
  error.value = ''
  created.value = null
  qrData.value = ''
  busy.value = false
  form.requireCode = true
  form.code = ''
  form.expire = 'forever'
  form.date = ''
}

watch(() => [props.open, props.item?.path], () => { if (props.open) reset() })

const today = computed(() => localDayString(Date.now() + 86400000))

async function createShare() {
  if (!props.item?.path) return
  if (form.expire === 'date' && !form.date) { error.value = '请选择到期日期'; return }
  busy.value = true
  error.value = ''
  try {
    const preset = PRESETS.find(p => p.key === form.expire)
    const payload = {
      path: props.item.path,
      requireCode: form.requireCode,
      code: form.requireCode ? form.code.trim() || undefined : undefined,
      expireMode: form.expire === 'forever' ? 'forever' : form.expire === 'date' ? 'date' : 'days',
      expireDays: preset?.days || null,
      expireDate: form.expire === 'date' ? form.date : null
    }
    created.value = await shareRecordsApi.create(payload)
    try { qrData.value = (await shareApi.qr(created.value.url, 320)).dataUrl }
    catch { qrData.value = '' }
    emit('created', created.value)
    toast.success('分享链接已创建')
  } catch (err) { error.value = friendlyError(err) }
  finally { busy.value = false }
}

async function copy(text, message = '已复制到剪贴板') {
  try { await navigator.clipboard.writeText(text); toast.success(message) }
  catch { toast.warn('复制失败，请手动选择文本') }
}

function downloadQr() {
  if (!qrData.value) return
  const a = document.createElement('a')
  a.href = qrData.value
  a.download = `${props.item?.name || 'share'}-qrcode.png`
  document.body.appendChild(a); a.click(); a.remove()
  toast.success('二维码已下载')
}

const createdExpireText = computed(() => {
  const c = created.value
  if (!c) return ''
  return c.expiresAt ? `有效期至 ${formatDateTime(c.expiresAt)}` : '永久有效'
})
</script>

<template>
  <Modal :open="open" :title="`分享 · ${item?.name || ''}`" icon="share" @close="emit('close')">
    <div class="share-preview">
      <Icon name="info" :size="15" />
      <span>需要对方打开页面、输入提取码的分享链接。想「拿到地址就直接下载、不用登录」，请用文件右键的「获取下载链接」。</span>
    </div>

    <p v-if="error" class="share-error">{{ error }}</p>

    <template v-if="!created">
      <div class="field">
        <label>提取码</label>
        <div class="share-code-row">
          <input v-model="form.code" class="input" maxlength="8" :disabled="!form.requireCode"
                 :placeholder="form.requireCode ? '留空自动生成，也可自定义 2~8 位字母数字' : '无需提取码'"
                 @input="form.code = form.code.replace(/[^A-Za-z0-9]/g, '')">
          <button class="btn" :disabled="!form.requireCode" title="随机生成一个提取码" @click="form.code = randomCode()">
            <Icon name="refresh" :size="15" />随机
          </button>
        </div>
        <label class="share-inline-check">
          <input v-model="form.requireCode" type="checkbox" @change="form.requireCode || (form.code = '')">
          <span>需要提取码才能访问（关闭后任何人凭链接即可下载）</span>
        </label>
      </div>

      <div class="field">
        <label>有效期</label>
        <div class="share-preset-row">
          <button v-for="p in PRESETS" :key="p.key" class="share-chip"
                  :class="{ active: form.expire === p.key }" @click="form.expire = p.key">{{ p.label }}</button>
        </div>
        <input v-if="form.expire === 'date'" v-model="form.date" class="input" type="date" :min="today">
        <p v-if="form.expire === 'date'" class="hint">按所选日期当天 23:59:59 失效。</p>
      </div>

      <button class="btn btn-primary share-create-btn" :disabled="busy" @click="createShare">
        <Icon v-if="!busy" name="share" :size="16" /><span v-else class="spinner" />
        {{ busy ? '正在创建…' : '创建分享链接' }}
      </button>
    </template>

    <template v-else>
      <div class="share-result">
        <div class="share-result-head">
          <Icon name="checkCircle" :size="18" />
          <span>分享链接已生成</span>
          <span class="chip accent">{{ createdExpireText }}</span>
        </div>
        <div class="share-result-link" @click="copy(created.shareText, '链接和提取码已复制')">
          <span class="share-result-url">{{ created.url }}</span>
          <span v-if="created.requireCode" class="share-result-code">提取码 <b>{{ created.code }}</b></span>
        </div>
        <div class="share-result-actions">
          <button class="btn btn-primary btn-sm" @click="copy(created.shareText, '链接和提取码已复制')">
            <Icon name="copy" :size="14" />复制链接及提取码
          </button>
          <button class="btn btn-sm" title="不含 ?pwd= 的裸链接，打开后需手动输入提取码" @click="copy(created.urlPlain, '纯链接已复制')">
            <Icon name="link" :size="14" />纯链接
          </button>
          <button v-if="created.requireCode" class="btn btn-sm" @click="copy(created.code, '提取码已复制')">
            <Icon name="keyboard" :size="14" />提取码
          </button>
        </div>
        <p v-if="created.requireCode" class="hint" style="margin:10px 0 0">
          链接末尾带 <code>?pwd=</code>，对方打开会自动填好提取码；想分开告知就用「纯链接」+ 提取码。
        </p>
      </div>

      <div v-if="qrData" class="share-qr">
        <img :src="qrData" alt="分享链接二维码">
        <div class="share-qr-side">
          <p class="hint">{{ created.requireCode ? '二维码同样带着提取码，手机扫码直接进入。' : '手机扫码即可打开分享页。' }}</p>
          <button class="btn btn-sm" @click="downloadQr"><Icon name="download" :size="14" />下载二维码</button>
        </div>
      </div>

      <p class="hint">想改提取码或延长有效期？到「分享记录」里操作，新链接会同步更新 pwd。</p>
    </template>

    <template #footer>
      <button class="btn" @click="emit('close')">{{ created ? '完成' : '关闭' }}</button>
      <a v-if="created" class="btn btn-primary" :href="created.url" target="_blank" rel="noopener">
        <Icon name="eye" :size="15" />打开分享页
      </a>
    </template>
  </Modal>
</template>
