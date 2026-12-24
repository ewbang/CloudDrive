<script setup>
import { ref, computed, watch } from 'vue'
import Modal from './Modal.vue'
import Icon from './Icon.vue'
import { downloadLinksApi, shareApi } from '../api/index.js'
import { toast, friendlyError } from '../composables/useToast.js'
import { formatDateTime } from '../utils/datetime.js'
import { copyText } from '../utils/clipboard.js'

const props = defineProps({ open: Boolean, item: Object, initial: Object })
const emit = defineEmits(['close', 'generated'])

const PRESETS = [
  { key: '1h', label: '1 小时', seconds: 3600 },
  { key: '1d', label: '1 天', seconds: 86400 },
  { key: '7d', label: '7 天', seconds: 604800 },
  { key: '30d', label: '30 天', seconds: 2592000 },
  { key: 'forever', label: '永久有效', seconds: 'forever' }
]

const preset = ref('7d')
const cdnPreset = ref('7d')
const useCdn = ref(false)
const busy = ref(false)
const error = ref('')
const result = ref(null)
const copied = ref('')
const cdn = ref(null)
const cdnBusy = ref(false)
const more = ref(false)
const showQr = ref(false)
const qr = ref('')
const hasCdn = computed(() => !!(cdn.value?.available && cdn.value.url))
const active = computed(() => useCdn.value ? cdn.value : result.value)
const ttl = key => PRESETS.find(p => p.key === key).seconds
let session = 0
let request = 0

watch(() => [props.open, props.item?.path], () => {
  session++
  request++
  if (!props.open) return
  const init = props.initial
  result.value = init?.url && init.path === props.item?.path && (!init.expiresAt || init.expiresAt > Date.now()) ? init : null
  const duration = init?.expiresAt ? (init.expiresAt - init.createdAt) / 1000 : 'forever'
  preset.value = result.value ? PRESETS.find(p => p.seconds === duration)?.key || '7d' : '7d'
  cdnPreset.value = '7d'
  cdn.value = null
  useCdn.value = more.value = showQr.value = busy.value = false
  copied.value = error.value = qr.value = ''
  loadCdn()
}, { immediate: true })

watch(() => active.value?.url, () => {
  showQr.value = false
  qr.value = ''
  copied.value = ''
})

async function loadCdn() {
  const id = ++request
  cdnBusy.value = true
  try {
    const data = await downloadLinksApi.cdn(props.item.path, ttl(cdnPreset.value))
    if (id === request) cdn.value = data
  } catch (err) {
    if (id === request) cdn.value = { reason: friendlyError(err) }
  } finally {
    if (id === request) {
      cdnBusy.value = false
      if (!hasCdn.value) useCdn.value = false
    }
  }
}

async function run(fn) {
  if (busy.value) return
  const id = session
  busy.value = true
  error.value = ''
  try { await fn(() => id === session) }
  catch (err) { if (id === session) error.value = friendlyError(err) }
  finally { if (id === session) busy.value = false }
}

function generate({ both = false, replace = false } = {}) {
  run(async current => {
    if (replace || ((!useCdn.value || both) && !result.value)) {
      const data = await downloadLinksApi.create(props.item.path, ttl(preset.value))
      if (!current()) return
      result.value = data
      emit('generated', data)
      if (replace) {
        more.value = false
        toast.success('新链接已生成，旧链接仍按原有效期生效')
        return
      }
    }
    const text = both ? '默认下载链接：' + result.value.url + '\nCDN 直链下载：' + cdn.value.url : active.value.url
    const ok = await copyText(text)
    if (!current()) return
    if (ok) {
      copied.value = text
      toast.success(both ? '两条链接已复制' : '下载链接已复制')
    } else toast.warn('请选中地址手动复制')
  })
}

function revoke() {
  run(async current => {
    await downloadLinksApi.revoke(result.value.id)
    if (!current()) return
    result.value = null
    more.value = false
    emit('generated', null)
    toast.success('本站链接已撤销')
  })
}

function toggleQr() {
  if (showQr.value) { showQr.value = false; return }
  run(async current => {
    const data = qr.value || active.value.qrDataUrl || (await shareApi.qr(active.value.url, 320)).dataUrl
    if (current()) { qr.value = data; showQr.value = true }
  })
}
</script>

<template>
  <Modal :open="open" title="下载链接" icon="download" @close="emit('close')">
    <div class="download-body">
      <strong class="filename" :title="item?.name">{{ item?.name }}</strong>
      <div v-if="hasCdn" class="link-switch" role="group" aria-label="链接类型">
        <button v-for="(label, i) in ['本站链接', 'CDN 直链']" :key="label" :aria-pressed="useCdn === !!i"
          :disabled="busy || cdnBusy" @click="useCdn = !!i; more = false; error = ''">{{ label }}</button>
      </div>
      <div v-if="(!useCdn && !result) || (useCdn && cdn?.signed)" class="options">
        <span>有效期</span>
        <select v-if="useCdn" v-model="cdnPreset" class="input" aria-label="CDN 有效期" :disabled="busy || cdnBusy" @change="loadCdn">
          <option v-for="p in PRESETS.slice(0, 3)" :key="p.key" :value="p.key">{{ p.label }}</option>
        </select>
        <select v-else v-model="preset" class="input" aria-label="有效期" :disabled="busy">
          <option v-for="p in PRESETS" :key="p.key" :value="p.key">{{ p.label }}</option>
        </select>
      </div>
      <input v-if="active?.url" class="input address" :value="active.url" readonly aria-label="下载地址" @focus="$event.target.select()" />
      <div class="hint">
        持有链接即可下载，无需登录。{{ useCdn ? 'CDN 直链无法在本站撤销。' : '本站链接可随时撤销。' }}
        <div v-if="active?.url">{{ active.expiresAt ? '到期时间 ' + formatDateTime(active.expiresAt) : useCdn ? '有效期由云存储决定' : '永久有效' }}</div>
      </div>
      <p v-if="error" class="share-error" role="alert">{{ error }}</p>
      <div v-if="more" class="extras">
        <div class="tools">
          <a v-if="active?.url" class="btn btn-sm" :href="active.url" target="_blank" rel="noopener">试下载</a>
          <button v-if="active?.url" class="btn btn-sm" :disabled="busy || cdnBusy" @click="toggleQr">{{ showQr ? '收起二维码' : '二维码' }}</button>
          <button v-if="hasCdn" class="btn btn-sm" :disabled="busy || cdnBusy" @click="generate({ both: true })">复制两条链接</button>
          <button v-if="!useCdn && result" class="btn btn-sm" :disabled="busy" style="color:var(--danger)" @click="revoke">撤销链接</button>
        </div>
        <img v-if="showQr" :src="qr" alt="下载二维码" width="144" height="144">
        <div v-if="!useCdn && result" class="options">
          <span>新链接有效期</span>
          <select v-model="preset" class="input" aria-label="新链接有效期" :disabled="busy">
            <option v-for="p in PRESETS" :key="p.key" :value="p.key">{{ p.label }}</option>
          </select>
          <button class="btn btn-sm" :disabled="busy" @click="generate({ replace: true })">重新生成</button>
        </div>
        <span v-if="useCdn" class="hint">{{ cdn.providerName }} · {{ cdn.domain }}</span>
        <span v-else-if="cdn?.reason && !hasCdn && cdn.provider !== 'local'" class="hint">CDN 直链不可用：{{ cdn.reason }}</span>
      </div>
    </div>
    <template #footer>
      <button v-if="active?.url || hasCdn || (cdn?.reason && cdn.provider !== 'local')" class="btn" :aria-expanded="more" @click="more = !more">{{ more ? '收起' : '更多操作' }}</button>
      <button class="btn btn-primary" :disabled="busy || (useCdn && cdnBusy)" @click="generate()">
        <Icon name="copy" :size="15" />{{ active?.url ? (copied === active.url ? '已复制' : '复制链接') : '生成并复制' }}
      </button>
    </template>
  </Modal>
</template>

<style scoped>
.download-body, .extras { display: grid; grid-template-columns: minmax(0, 1fr); gap: 14px; overflow-wrap: anywhere; }
.filename { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.link-switch { display: flex; background: var(--surface-2); padding: 4px; border-radius: 10px; }
.link-switch button { flex: 1; background: transparent; border: 0; color: var(--text-muted); padding: 8px; border-radius: 7px; }
.link-switch button[aria-pressed=true] { background: var(--surface); color: var(--primary); font-weight: 600; box-shadow: var(--shadow-sm); }
.options, .tools { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.options span { margin-right: auto; font-size: var(--fs-sm); }
.options select { width: auto; min-height: 34px; padding: 5px 10px; }
.address { font-family: var(--mono); font-size: var(--fs-xs); }
.extras { border-top: 1px solid var(--border); padding-top: 14px; }
.extras img { justify-self: center; padding: 5px; border-radius: 8px; background: white; }
</style>
