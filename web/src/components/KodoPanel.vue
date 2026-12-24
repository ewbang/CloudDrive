<script setup>
import { ref, reactive, computed, watch } from 'vue'
import Icon from './Icon.vue'
import SettingField from './SettingField.vue'
import RootPathPicker from './RootPathPicker.vue'
import { kodoApi } from '../api/index.js'
import { toast, friendlyError } from '../composables/useToast.js'

/**
 * 七牛云 KODO 设置面板。
 *
 * 状态与表单自持，与 OSS / COS / USS 面板互不干扰；父组件只接「是否有未保存改动」。
 * 样式钩子沿用 cos-* 系列（main.css 里是通用的云存储面板样式），无需重复一套 CSS。
 * KODO 走服务端内置的 REST 客户端，不需要安装任何 SDK。
 */
const props = defineProps({ active: Boolean })
const emit = defineEmits(['changed', 'dirty'])

const FIELDS = [
  'enabled', 'accessKey', 'secretKey', 'bucket', 'region', 'domain',
  'uploadDomain', 'apiDomain', 'publicAccess', 'prefix', 'mountPath', 'secure'
]
const DEFAULTS = {
  enabled: false, accessKey: '', secretKey: '', bucket: '', region: '', domain: '',
  uploadDomain: '', apiDomain: '', publicAccess: false,
  prefix: '', mountPath: '/kodo', secure: true
}

const info = ref(null)
const loading = ref(false)
const busy = ref(false)
const testing = ref(false)
const advanced = ref(false)
const verify = ref(false)
const confirmRemove = ref(false)
const notice = reactive({ type: '', text: '' })
const testMsg = reactive({ type: '', text: '' })
const form = reactive({ ...DEFAULTS })
const original = reactive({ ...DEFAULTS })
const pickerOpen = ref(false)

/** 表单填全了能浏览；已经生效的配置（.env / config.yaml）也能浏览（服务端会回退到挂载凭据） */
const canBrowse = computed(() =>
  (!!form.bucket && !!form.accessKey) ||
  (!!info.value?.source && info.value.source !== 'none'))

function onPickRoot(p) {
  form.prefix = p
}

const dirty = computed(() => FIELDS.some(k => String(form[k]) !== String(original[k])))
watch(dirty, v => emit('dirty', v), { immediate: true })

const sourceLabel = computed(() => ({
  web: '本机设置 · 当前生效', file: '安装配置', env: '安装配置', none: '未配置'
}[info.value?.source] || '—'))
const kodoMounts = computed(() => (info.value?.mounts || []).filter(m => m.type === 'kodo'))

function setNotice(type, text) { notice.type = type; notice.text = text }

function apply(d) {
  info.value = d
  const s = d?.settings || {}
  form.enabled = !!d?.enabled
  for (const k of [
    'accessKey', 'bucket', 'region', 'domain', 'uploadDomain', 'apiDomain',
    'publicAccess', 'prefix', 'mountPath', 'secure'
  ]) form[k] = s[k] ?? DEFAULTS[k]
  // 密钥永不回填：输入框留空即表示「沿用已保存的值」
  form.secretKey = ''
  Object.assign(original, { ...form })
}

async function load() {
  loading.value = true
  setNotice('', '')
  try {
    apply(await kodoApi.get())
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

async function save() {
  const r = await kodoApi.save(payload())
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
    const r = await kodoApi.test(payload())
    const stages = [
      r?.writable && '上传写入',
      r?.readable && '元数据回读',
      r?.downloadable && '下载直链',
      r?.deletable && '删除'
    ].filter(Boolean)
    if (r?.warning) {
      // 已连上但预览直链 / 删除等局部不通：不算失败，但必须显式告知，不能只说「连接正常」
      testMsg.type = 'error'
      testMsg.text = r.warning
    } else {
      testMsg.type = 'success'
      let text = `连接正常：${r.bucket}${r.region ? ' @ ' + r.region : ''}，已验证 ${stages.join(' / ')}。`
      if (r.root) {
        const dirCount = Array.isArray(r.root.dirs) ? r.root.dirs.length : (Number(r.root.dirs) || 0)
        text += r.root.empty
          ? ` 根路径「${r.root.path || '空间根目录'}」下暂无内容。`
          : ` 根路径「${r.root.path || '空间根目录'}」下有 ${dirCount} 个文件夹、${r.root.files || 0} 个文件${r.root.truncated ? '（仅统计前 1000 项）' : ''}。`
      }
      if (r.autoCorrectedUploadHost) text += ` 七牛提示正确上传域名为 ${r.autoCorrectedUploadHost}，保存时会自动写入。`
      testMsg.text = text
    }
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
    await kodoApi.remove()
    confirmRemove.value = false
    await load()
    emit('changed')
    toast.success('已移除网页 KODO 配置')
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
  <div class="kodo-panel cos-panel">
    <div class="settings-section-head">
      <h3>七牛云 KODO</h3>
      <p>接入七牛云对象存储。填写 AccessKey、SecretKey、空间名与下载域名即可，凭据加密保存在本机，不会下发到浏览器。</p>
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
          <span class="hint" style="margin-left:auto">内置 REST 客户端</span>
          <span class="chip accent">无需 SDK</span>
        </div>
        <div v-if="info?.effective" class="cos-effective">
          <Icon name="cloud" :size="15" />
          <span>{{ info.effective.mountPath }} → {{ info.effective.bucket }}<template v-if="info.effective.domain"> · {{ info.effective.domain }}</template><template v-if="info.effective.prefix"> / {{ info.effective.prefix }}</template></span>
        </div>
        <div v-for="m in kodoMounts" :key="m.path" class="cos-mount-row">
          <span class="chip" :class="m.available ? 'accent' : 'danger'">{{ m.available ? '在线' : '离线' }}</span>
          <span>{{ m.name }} · {{ m.path }} · {{ m.type }}</span>
          <span v-if="m.reason" class="hint">{{ m.reason }}</span>
        </div>
        <div v-if="info?.mountAdjusted" class="cos-warn">
          挂载路径 {{ info.mountAdjusted.requested }} 已被占用，KODO 已自动改挂到
          {{ info.mountAdjusted.effective }}，本地文件仍然可见。想换个位置，修改下方「网盘内挂载路径」即可。
        </div>
        <div v-if="info?.credentialsBroken" class="cos-warn">凭据无法解密（加密密钥可能已更换），请重新填写 AccessKey 与 SecretKey 后保存。</div>
        <div v-else-if="info?.incomplete" class="cos-warn">配置尚未填全，当前不会挂载云端存储。</div>
        <div v-else-if="info?.configured && !info?.enabled" class="cos-warn">已保存配置草稿但尚未启用；打开下方开关并保存即可挂载。</div>
        <div class="cos-hint">
          <Icon name="info" :size="14" />
          <span>私有空间会自动为下载 / 分享直链签发有时效的下载凭证；若七牛空间设为公开，请在「更多选项」中勾选「公开空间」，直链将不再附带签名。四种云存储可同时挂载，各自占一个「存储空间」。</span>
        </div>
      </div>

      <div class="settings-card">
        <SettingField :item="{ key: 'kodo.enabled', label: '启用七牛云存储挂载', type: 'boolean', onText: '已启用', offText: '已关闭', hint: '关闭后仅保存配置草稿，不改动当前网盘。' }"
          :model-value="form.enabled" @update:model-value="v => form.enabled = v" />
        <div class="field">
          <label>AccessKey</label>
          <input v-model="form.accessKey" class="input" autocomplete="off" spellcheck="false" placeholder="七牛控制台 → 密钥管理" />
        </div>
        <div class="field">
          <label>SecretKey</label>
          <input v-model="form.secretKey" class="input" type="password" autocomplete="new-password"
            :placeholder="info?.settings?.hasSecretKey ? '已保存，留空表示不修改' : '请输入'" />
        </div>
        <div class="field">
          <label>空间名 Bucket</label>
          <input v-model="form.bucket" class="input" spellcheck="false" placeholder="my-clouddrive" />
          <span class="hint">七牛控制台「对象存储 → 空间管理」里的空间名称，不含域名部分。</span>
        </div>
        <div class="field">
          <label>下载域名</label>
          <input v-model="form.domain" class="input" spellcheck="false" placeholder="cdn.example.com" />
          <span class="hint">空间绑定的 CDN 加速域名或七牛测试域名，用于读取文件与生成直链。<strong>只填主机名</strong>，不要带 <code>http://</code> 或路径；该域名必须已绑定此空间且可被访问。私有空间靠它签发下载凭证，填错或证书不匹配会让预览 / 下载直接 401；域名只支持 HTTP 时请到「更多选项」取消勾选「下载与预览使用 HTTPS」（上传直传始终走 HTTPS）。</span>
        </div>
        <div class="field">
          <label>根路径（可选）</label>
          <div class="root-row">
            <input v-model="form.prefix" class="input" spellcheck="false" placeholder="留空 = 空间根目录" />
            <button class="btn btn-sm" type="button" :disabled="!canBrowse" @click="pickerOpen = true">
              <Icon name="folderOpen" :size="14" />浏览选择
            </button>
            <button v-if="form.prefix" class="btn btn-sm" type="button" @click="form.prefix = ''">清空</button>
          </div>
          <span class="hint">指定空间里的某个文件夹作为网盘根目录：网盘只显示该文件夹下的内容，上传也写进这里，空间里其余文件完全不受影响。留空表示直接用空间根目录。</span>
          <span v-if="!canBrowse" class="hint">填好空间名与 AccessKey 后，即可浏览空间里已有的文件夹。</span>
        </div>
        <div class="field">
          <label>网盘内挂载路径</label>
          <input v-model="form.mountPath" class="input" spellcheck="false" placeholder="/kodo" />
          <span class="hint">云端存储挂在本地的子路径下，侧边栏会同时显示「本地存储」与「七牛云存储」。默认 <code>/kodo</code>；填 <code>/</code> 会自动改为 <code>/kodo</code>，避免本地文件被云端遮住。</span>
        </div>
      </div>

      <details class="adv-block" :open="advanced">
        <summary>
          <Icon name="settings" :size="15" />
          <span class="adv-title">更多选项</span>
          <span class="adv-count">地域 · 公开空间 · 自定义 API 域名 · HTTPS</span>
          <Icon name="chevronDown" :size="15" class="adv-caret" />
        </summary>
        <div class="adv-body">
          <div class="field">
            <label>地域 Region（可选）</label>
            <input v-model="form.region" class="input" spellcheck="false" placeholder="留空使用默认上传域名" />
            <span class="hint">决定上传域名：<code>z0</code> 华东、<code>z1</code> 华北、<code>z2</code> 华南、<code>na0</code> 北美、<code>as0</code> 新加坡，也支持 <code>cn-east-2</code> / <code>ap-southeast-2</code> / <code>ap-southeast-3</code>。地域填错时七牛会返回 <code>incorrect region</code> 并在错误里给出正确上传域名，程序会自动纠正并重试；也可以直接在下方「上传域名」手动指定。此项只影响上传，不影响列目录与下载。</span>
          </div>
          <div class="field">
            <label>上传域名（可选）</label>
            <input v-model="form.uploadDomain" class="input" spellcheck="false" placeholder="up.qiniup.com" />
            <span class="hint">特殊网络环境或自建上传加速时填写，留空按地域自动选择。</span>
          </div>
          <div class="field">
            <label>管理 API 域名（可选）</label>
            <input v-model="form.apiDomain" class="input" spellcheck="false" placeholder="rs.qiniuapi.com" />
            <span class="hint">私有云 / 专有 Region 才需要修改，留空使用七牛官方管理域名。</span>
          </div>
          <label class="cos-check"><input v-model="form.publicAccess" type="checkbox" /><span>公开空间（直链不带签名）</span></label>
          <label class="cos-check" style="margin-top:10px"><input v-model="form.secure" type="checkbox" /><span title="只影响下载、预览与直链生成；上传直传始终走 HTTPS（浏览器契约，无法用 HTTP）">下载与预览使用 HTTPS</span></label>
          <label class="cos-check" style="margin-top:10px"><input v-model="verify" type="checkbox" /><span>保存前先验证连接</span></label>
        </div>
      </details>

      <div class="pw-actions" style="margin-top:14px">
        <button class="btn" type="button" :disabled="busy || testing" @click="onTest">
          <Icon name="refresh" :size="15" />{{ testing ? '测试中…' : '测试连接' }}
        </button>
        <span v-if="testMsg.text" class="hint test-result" :class="testMsg.type">{{ testMsg.text }}</span>
        <span v-else class="hint">测试会用当前填写的内容，临时写入并删除一个隐藏探测文件，逐段验证上传、元数据、下载直链与删除，不会留下文件。</span>
      </div>

      <div v-if="info?.configured" class="settings-danger-zone">
        <div>
          <strong>移除网页配置</strong>
          <p class="hint">删除保存在本机的 KODO 配置，回退到安装时的配置。不会删除云端文件。</p>
        </div>
        <button class="btn btn-danger" type="button" :disabled="busy" @click="onRemove">
          <Icon name="trash" :size="15" />{{ confirmRemove ? '确认移除？' : '移除配置' }}
        </button>
      </div>
    </template>

    <RootPathPicker :open="pickerOpen" provider="kodo" :draft="payload()" :initial="form.prefix"
      @close="pickerOpen = false" @select="onPickRoot" />
  </div>
</template>
