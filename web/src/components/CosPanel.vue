<script setup>
import { ref, reactive, computed, watch } from 'vue'
import Icon from './Icon.vue'
import SettingField from './SettingField.vue'
import RootPathPicker from './RootPathPicker.vue'
import { cosApi } from '../api/index.js'
import { toast, friendlyError } from '../composables/useToast.js'

/**
 * 腾讯云 COS 设置面板。
 *
 * 与阿里云 OSS 面板并列，但状态与表单自持：两块云存储的保存、测试、移除互不干扰，
 * 一处填错不会把另一处已经生效的配置一起带下线。父组件只负责「是否有未保存改动」。
 */
const props = defineProps({ active: Boolean })
const emit = defineEmits(['changed', 'dirty'])

const FIELDS = ['enabled', 'secretId', 'secretKey', 'sessionToken', 'bucket', 'region', 'domain', 'prefix', 'mountPath', 'secure']
const DEFAULTS = {
  enabled: false, secretId: '', secretKey: '', sessionToken: '',
  bucket: '', region: 'ap-guangzhou', domain: '', prefix: '', mountPath: '/cos', secure: true
}

const info = ref(null)
const loading = ref(false)
const busy = ref(false)
const testing = ref(false)
const advanced = ref(false)
const verify = ref(false)
const confirmRemove = ref(false)
const notice = reactive({ type: '', text: '' })
/** 测试结果就近显示在按钮旁：面板较长，顶部的 notice 常在视口之外，点了会以为没反应 */
const testMsg = reactive({ type: '', text: '' })
const form = reactive({ ...DEFAULTS })
const original = reactive({ ...DEFAULTS })
const pickerOpen = ref(false)

/**
 * 根路径选择器：表单填全了能浏览；已经生效的配置（.env / config.yaml）也能浏览——
 * 服务端会回退到当前挂载的凭据，因此老站点点开就能直接挑文件夹。
 */
const canBrowse = computed(() =>
  (!!form.bucket && !!form.region && !!form.secretId) ||
  (!!info.value?.source && info.value.source !== 'none'))

function onPickRoot(p) {
  form.prefix = p
}

const dirty = computed(() => FIELDS.some(k => String(form[k]) !== String(original[k])))
watch(dirty, v => emit('dirty', v), { immediate: true })

const sourceLabel = computed(() => ({
  web: '本机设置 · 当前生效', file: '安装配置', env: '安装配置', none: '未配置'
}[info.value?.source] || '—'))
// 云端挂载可能不止一个（例如同时接了 OSS 与 COS），这里只展示 COS 自己的
const cosMounts = computed(() => (info.value?.mounts || []).filter(m => m.type === 'cos'))

function setNotice(type, text) { notice.type = type; notice.text = text }

function apply(d) {
  info.value = d
  const s = d?.settings || {}
  form.enabled = !!d?.enabled
  for (const k of ['secretId', 'bucket', 'region', 'domain', 'prefix', 'mountPath', 'secure']) {
    form[k] = s[k] ?? DEFAULTS[k]
  }
  // 密钥永不回填：输入框留空即表示「沿用已保存的值」
  form.secretKey = ''
  form.sessionToken = ''
  Object.assign(original, { ...form })
}

async function load() {
  loading.value = true
  setNotice('', '')
  try {
    apply(await cosApi.get())
  } catch (err) {
    setNotice('error', friendlyError(err))
  } finally {
    loading.value = false
  }
}

watch(() => props.active, v => { if (v) load() }, { immediate: true })

function payload() {
  const p = {}
  for (const k of FIELDS) p[k] = form[k]
  p.verify = verify.value
  return p
}

/** 供父组件统一保存时调用；返回后端响应（可能带 warning）。 */
async function save() {
  const r = await cosApi.save(payload())
  apply(r)
  emit('changed')
  return r
}

function isDirty() { return dirty.value }

async function onTest() {
  if (testing.value || busy.value) return
  testing.value = true
  testMsg.type = ''
  testMsg.text = ''
  setNotice('', '')
  try {
    const r = await cosApi.test(payload())
    // dirs 应为数组；旧版服务端回的是数字，两种都消化掉，避免渲染出「undefined 个文件夹」
    const dirCount = Array.isArray(r?.root?.dirs) ? r.root.dirs.length : (Number(r?.root?.dirs) || 0)
    const rootText = r?.root
      ? (r.root.empty
          ? `，根路径「${r.root.path || '存储桶根目录'}」下暂无内容`
          : `，根路径「${r.root.path || '存储桶根目录'}」下有 ${dirCount} 个文件夹、${r.root.files || 0} 个文件${r.root.truncated ? '（仅统计前 1000 项）' : ''}`)
      : (Number.isFinite(r?.objects) ? `，根路径下可读到 ${r.objects} 项` : '')
    testMsg.type = 'success'
    testMsg.text = `连接正常：${r.bucket} @ ${r.region}${rootText}。`
  } catch (err) {
    testMsg.type = 'error'
    testMsg.text = friendlyError(err)
  } finally {
    testing.value = false
  }
}

async function onRemove() {
  if (!confirmRemove.value) { confirmRemove.value = true; return }
  if (busy.value) return
  busy.value = true
  setNotice('', '')
  try {
    await cosApi.remove()
    confirmRemove.value = false
    await load()
    emit('changed')
    toast.success('已移除网页 COS 配置')
    setNotice('success', '网页配置已移除，已回退到安装时的配置。')
  } catch (err) {
    setNotice('error', friendlyError(err))
  } finally {
    busy.value = false
  }
}

function review() {
  return { name: form.bucket, mount: form.mountPath, enabled: form.enabled, verify: verify.value }
}
defineExpose({ isDirty, save, load, review })
</script>

<template>
  <div class="cos-panel">
    <div class="settings-section-head">
      <h3>腾讯云 COS</h3>
      <p>接入腾讯云对象存储。填写 SecretId、SecretKey、存储桶与地域即可，凭据加密保存在本机，不会下发到浏览器。</p>
    </div>

    <div v-if="loading" class="cos-loading"><div class="spinner" /><span>正在读取设置…</span></div>

    <template v-else>
      <div v-if="notice.text" class="cos-notice" :class="notice.type">
        <Icon :name="notice.type === 'success' ? 'check' : 'info'" :size="15" />
        <span>{{ notice.text }}</span>
      </div>

      <div class="cos-status">
        <div class="cos-status-line">
          <span class="hint">当前生效来源</span>
          <span class="chip" :class="info?.source === 'web' ? 'accent' : ''">{{ sourceLabel }}</span>
          <span class="hint" style="margin-left:auto">cos-nodejs-sdk-v5</span>
          <span class="chip" :class="info?.sdkInstalled ? 'accent' : 'danger'">{{ info?.sdkInstalled ? '已安装' : '未安装' }}</span>
        </div>
        <div v-if="info?.effective" class="cos-effective">
          <Icon name="cloud" :size="15" />
          <span>{{ info.effective.mountPath }} → {{ info.effective.bucket }} @ {{ info.effective.region }}<template v-if="info.effective.domain"> · {{ info.effective.domain }}</template></span>
        </div>
        <div v-for="m in cosMounts" :key="m.path" class="cos-mount-row">
          <span class="chip" :class="m.available ? 'accent' : 'danger'">{{ m.available ? '在线' : '离线' }}</span>
          <span>{{ m.name }} · {{ m.path }} · {{ m.type }}</span>
          <span v-if="m.reason" class="hint">{{ m.reason }}</span>
        </div>
        <div v-if="info?.mountAdjusted" class="cos-warn">
          挂载路径 {{ info.mountAdjusted.requested }} 已被占用，COS 已自动改挂到
          {{ info.mountAdjusted.effective }}，本地文件仍然可见。想换个位置，修改下方「网盘内挂载路径」即可。
        </div>
        <div v-if="info?.credentialsBroken" class="cos-warn">凭据无法解密（加密密钥可能已更换），请重新填写 SecretId 与 SecretKey 后保存。</div>
        <div v-else-if="info?.incomplete" class="cos-warn">配置尚未填全，当前不会挂载云端存储。</div>
        <div v-else-if="info?.configured && !info?.enabled" class="cos-warn">已保存配置草稿但尚未启用；打开下方开关并保存即可挂载。</div>
        <div v-if="info && !info.sdkInstalled" class="cos-warn">
          缺少腾讯云存储组件。请安装完整版本后重启服务，否则这个存储空间会一直显示「离线」。
        </div>
        <div v-if="info?.ossMounted" class="cos-hint">
          <Icon name="info" :size="14" />
          <span>阿里云 OSS 已同时挂载，两者会在侧边栏各自占一个「存储空间」，可并存使用。</span>
        </div>
      </div>

      <div class="settings-card">
        <SettingField :item="{ key: 'cos.enabled', label: '启用腾讯云存储挂载', type: 'boolean', onText: '已启用', offText: '已关闭', hint: '关闭后仅保存配置草稿，不改动当前网盘。' }"
          :model-value="form.enabled" @update:model-value="v => form.enabled = v" />
        <div class="field">
          <label>SecretId</label>
          <input v-model="form.secretId" class="input" autocomplete="off" spellcheck="false" placeholder="AKID..." />
        </div>
        <div class="field">
          <label>SecretKey</label>
          <input v-model="form.secretKey" class="input" type="password" autocomplete="new-password"
            :placeholder="info?.settings?.hasSecretKey ? '已保存，留空表示不修改' : '请输入'" />
        </div>
        <div class="field">
          <label>存储桶名称</label>
          <input v-model="form.bucket" class="input" spellcheck="false" placeholder="my-clouddrive-1250000000" />
          <span class="hint">需使用完整名称，包含 APPID 后缀，例如 <code>my-clouddrive-1250000000</code>。</span>
        </div>
        <div class="field">
          <label>地域 Region</label>
          <input v-model="form.region" class="input" spellcheck="false" placeholder="ap-guangzhou" />
          <span class="hint">存储桶所在地域，例如 <code>ap-guangzhou</code>、<code>ap-shanghai</code>、<code>ap-beijing</code>。地域填错会报「存储桶不存在」。</span>
        </div>
        <div class="field">
          <label>自定义域名（可选）</label>
          <input v-model="form.domain" class="input" spellcheck="false" placeholder="cdn.example.com" />
          <span class="hint">已绑定存储桶的自定义源站域名 / CDN 域名。填写后所有读写与分享直链都会改用这个域名，留空则用腾讯云默认的 <code>cos.&lt;Region&gt;.myqcloud.com</code>。只填主机名，不要带 <code>http://</code> 或路径；该域名需允许写入操作。</span>
        </div>
        <div class="field">
          <label>根路径（可选）</label>
          <div class="root-row">
            <input v-model="form.prefix" class="input" spellcheck="false" placeholder="留空 = 存储桶根目录" />
            <button class="btn btn-sm" type="button" :disabled="!canBrowse" @click="pickerOpen = true">
              <Icon name="folderOpen" :size="14" />浏览选择
            </button>
            <button v-if="form.prefix" class="btn btn-sm" type="button" @click="form.prefix = ''">清空</button>
          </div>
          <span class="hint">指定存储桶里的某个文件夹作为网盘根目录：网盘只显示该文件夹下的内容，上传也写进这里，桶里其余文件完全不受影响。留空表示直接用存储桶根目录。</span>
          <span v-if="!canBrowse" class="hint">填好存储桶、地域与 SecretId 后，即可浏览桶里已有的文件夹。</span>
        </div>
        <div class="field">
          <label>网盘内挂载路径</label>
          <input v-model="form.mountPath" class="input" spellcheck="false" placeholder="/cos" />
          <span class="hint">云端存储挂在本地的子路径下，侧边栏会同时显示「本地存储」与「腾讯云存储」。默认 <code>/cos</code>；填 <code>/</code> 会自动改为 <code>/cos</code>，避免本地文件被云端遮住。</span>
        </div>
      </div>

      <details class="adv-block" :open="advanced">
        <summary>
          <Icon name="settings" :size="15" />
          <span class="adv-title">更多选项</span>
          <span class="adv-count">临时密钥 · HTTPS</span>
          <Icon name="chevronDown" :size="15" class="adv-caret" />
        </summary>
        <div class="adv-body">
          <div class="field">
            <label>临时密钥 SecurityToken（可选）</label>
            <input v-model="form.sessionToken" class="input" type="password" autocomplete="off"
              :placeholder="info?.settings?.hasSessionToken ? '已保存，留空表示不修改' : '使用临时密钥时填写'" />
            <span class="hint">使用联合身份临时访问凭证时填写；长期密钥请留空。</span>
          </div>
          <label class="cos-check"><input v-model="form.secure" type="checkbox" /><span title="只影响下载、预览与直链生成；上传直传始终走 HTTPS（浏览器契约，无法用 HTTP）">下载与预览使用 HTTPS</span></label>
          <label class="cos-check" style="margin-top:10px"><input v-model="verify" type="checkbox" /><span>保存前先验证连接</span></label>
        </div>
      </details>

      <div class="pw-actions" style="margin-top:14px">
        <button class="btn" type="button" :disabled="busy || testing" @click="onTest">
          <Icon name="refresh" :size="15" />{{ testing ? '测试中…' : '测试连接' }}
        </button>
        <span v-if="testMsg.text" class="hint test-result" :class="testMsg.type">{{ testMsg.text }}</span>
        <span v-else class="hint">测试会使用上方当前填写的内容，不需要先保存。</span>
      </div>

      <div v-if="info?.configured" class="settings-danger-zone">
        <div>
          <strong>移除网页配置</strong>
          <p class="hint">删除保存在本机的 COS 配置，回退到安装时的配置。不会删除云端文件。</p>
        </div>
        <button class="btn btn-danger" type="button" :disabled="busy" @click="onRemove">
          <Icon name="trash" :size="15" />{{ confirmRemove ? '确认移除？' : '移除配置' }}
        </button>
      </div>
    </template>

    <RootPathPicker :open="pickerOpen" provider="cos" :draft="payload()" :initial="form.prefix"
      @close="pickerOpen = false" @select="onPickRoot" />
  </div>
</template>
