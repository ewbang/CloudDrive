<script setup>
import { ref, reactive, computed, watch } from 'vue'
import Icon from './Icon.vue'
import SettingField from './SettingField.vue'
import RootPathPicker from './RootPathPicker.vue'
import { ussApi } from '../api/index.js'
import { toast, friendlyError } from '../composables/useToast.js'

/**
 * 又拍云 USS 设置面板。
 * 与 KodoPanel 同构：状态自持、样式钩子复用 cos-*、服务端内置 REST 客户端无需 SDK。
 * USS 有真实目录概念，私有服务下载由服务端代理，公开服务可走直链域名。
 */
const props = defineProps({ active: Boolean })
const emit = defineEmits(['changed', 'dirty'])

const FIELDS = [
  'enabled', 'service', 'operator', 'password', 'domain', 'apiDomain',
  'publicAccess', 'prefix', 'mountPath', 'secure'
]
const DEFAULTS = {
  enabled: false, service: '', operator: '', password: '', domain: '', apiDomain: '',
  publicAccess: false, prefix: '', mountPath: '/uss', secure: true
}

const info = ref(null)
const loading = ref(false)
const busy = ref(false)
const testing = ref(false)
const advanced = ref(false)
const verify = ref(false)
const confirmRemove = ref(false)
const notice = reactive({ type: '', text: '' })
const testMsg = reactive({ type: '', text: '', detail: '' })
const form = reactive({ ...DEFAULTS })
const original = reactive({ ...DEFAULTS })
const pickerOpen = ref(false)

/** 表单填全了能浏览；已经生效的配置（.env / config.yaml）也能浏览（服务端会回退到挂载凭据） */
const canBrowse = computed(() =>
  (!!form.service && !!form.operator) ||
  (!!info.value?.source && info.value.source !== 'none'))

function onPickRoot(p) {
  form.prefix = p
}

const dirty = computed(() => FIELDS.some(k => String(form[k]) !== String(original[k])))
watch(dirty, v => emit('dirty', v), { immediate: true })

const sourceLabel = computed(() => ({
  web: '本机设置 · 当前生效', file: '安装配置', env: '安装配置', none: '未配置'
}[info.value?.source] || '—'))
const ussMounts = computed(() => (info.value?.mounts || []).filter(m => m.type === 'uss'))

function setNotice(type, text) { notice.type = type; notice.text = text }

function apply(d) {
  info.value = d
  const s = d?.settings || {}
  form.enabled = !!d?.enabled
  for (const k of ['operator', 'service', 'domain', 'apiDomain', 'publicAccess', 'prefix', 'mountPath', 'secure']) {
    form[k] = s[k] ?? DEFAULTS[k]
  }
  // 操作员密码永不回填：输入框留空即表示「沿用已保存的值」
  form.password = ''
  Object.assign(original, { ...form })
  // 保存时带验证的话，把探测结论回显到面板顶部（warning 是确凿的权限缺失，
  // notice 只是「未能自动验证」的中性说明）
  if (d?.warning) setNotice('error', d.warning)
  else if (d?.notice) setNotice('info', d.notice)
}

async function load() {
  loading.value = true
  setNotice('', '')
  try {
    apply(await ussApi.get())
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
  const r = await ussApi.save(payload())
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
  testMsg.detail = ''
  setNotice('', '')
  try {
    const r = await ussApi.test(payload())
    const dirCount = Array.isArray(r?.root?.dirs) ? r.root.dirs.length : (Number(r?.root?.dirs) || 0)
    const rootText = r?.root
      ? (r.root.empty
          ? `，根路径「${r.root.path || '服务根目录'}」下暂无内容`
          : `，根路径「${r.root.path || '服务根目录'}」下有 ${dirCount} 个文件夹、${r.root.files || 0} 个文件${r.root.truncated ? '（仅统计前 1000 项）' : ''}`)
      : (Number.isFinite(r?.objects) ? `，根目录下可读到 ${r.objects} 项` : '')
    // 诊断行：把「实际发出什么请求、服务端回什么码、重试了几次」摊开。
    // 没有版本号说明后端还是旧版本（修复未部署），避免继续按旧结论排查。
    const probe = r?.deleteProbe
    const diag = [
      `诊断 v${r?.probeVersion || '?'}`,
      `DELETE ${probe?.status || '—'}${probe?.code ? '/' + probe.code : ''}`,
      Number(probe?.attempts) > 1 ? `重试 ${probe.attempts} 次` : '',
      Number(probe?.status) === 429 ? '并发锁' : '',
      r?.writable ? '同路径 PUT 已成功' : ''
    ].filter(Boolean)
    testMsg.detail = r?.probeVersion ? diag.join(' · ') : ''
    if (r?.warning) {
      // 服务端明确返回 40100017 / user need permission，才断言缺「可删除」权限
      testMsg.type = 'error'
      testMsg.text = r.warning
    } else if (r?.notice) {
      // 404 / 5xx / 超时只能说明「这次没验证成功」，不能说成操作员没权限
      testMsg.type = 'info'
      testMsg.text = r.notice
    } else {
      testMsg.type = 'success'
      testMsg.text = `连接正常：${r.service}${rootText}，读取、写入与删除权限均已验证。`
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
    await ussApi.remove()
    confirmRemove.value = false
    await load()
    emit('changed')
    toast.success('已移除网页 USS 配置')
    setNotice('success', '网页配置已移除，已回退到安装时的配置。')
  } catch (err) {
    setNotice('error', friendlyError(err))
  } finally {
    busy.value = false
  }
}

function review() {
  return { name: form.service, mount: form.mountPath, enabled: form.enabled, verify: verify.value }
}
defineExpose({ isDirty, save, load, review })
</script>

<template>
  <div class="uss-panel cos-panel">
    <div class="settings-section-head">
      <h3>又拍云 USS</h3>
      <p>接入又拍云云存储服务。填写服务名、操作员名与密码即可，凭据加密保存在本机，不会下发到浏览器。</p>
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
          <span>{{ info.effective.mountPath }} → {{ info.effective.service }}<template v-if="info.effective.domain"> · {{ info.effective.domain }}</template><template v-if="info.effective.prefix"> / {{ info.effective.prefix }}</template></span>
        </div>
        <div v-for="m in ussMounts" :key="m.path" class="cos-mount-row">
          <span class="chip" :class="m.available ? 'accent' : 'danger'">{{ m.available ? '在线' : '离线' }}</span>
          <span>{{ m.name }} · {{ m.path }} · {{ m.type }}</span>
          <span v-if="m.reason" class="hint">{{ m.reason }}</span>
        </div>
        <div v-if="info?.mountAdjusted" class="cos-warn">
          挂载路径 {{ info.mountAdjusted.requested }} 已被占用，USS 已自动改挂到
          {{ info.mountAdjusted.effective }}，本地文件仍然可见。想换个位置，修改下方「网盘内挂载路径」即可。
        </div>
        <div v-if="info?.credentialsBroken" class="cos-warn">凭据无法解密（加密密钥可能已更换），请重新填写操作员名与密码后保存。</div>
        <div v-else-if="info?.incomplete" class="cos-warn">配置尚未填全，当前不会挂载云端存储。</div>
        <div v-else-if="info?.configured && !info?.enabled" class="cos-warn">已保存配置草稿但尚未启用；打开下方开关并保存即可挂载。</div>
        <div class="cos-hint">
          <Icon name="info" :size="14" />
          <span>又拍云以「操作员名 + 密码」签名认证，密码只用于派生签名密钥。私有服务的文件下载由本站代理转发；公开服务可在「更多选项」中勾选并填写加速域名走直链。四种云存储可同时挂载。</span>
        </div>
      </div>

      <div class="settings-card">
        <SettingField :item="{ key: 'uss.enabled', label: '启用又拍云存储挂载', type: 'boolean', onText: '已启用', offText: '已关闭', hint: '关闭后仅保存配置草稿，不改动当前网盘。' }"
          :model-value="form.enabled" @update:model-value="v => form.enabled = v" />
        <div class="field">
          <label>服务名</label>
          <input v-model="form.service" class="input" autocomplete="off" spellcheck="false" placeholder="my-clouddrive" />
          <span class="hint">又拍云控制台「云存储 → 服务管理」里的服务名称，等同其他云厂商的 Bucket。</span>
        </div>
        <div class="field">
          <label>操作员名</label>
          <input v-model="form.operator" class="input" autocomplete="off" spellcheck="false" placeholder="operator" />
          <span class="hint">在「云存储 → 操作员授权」中创建，需勾选<strong>可读取 / 可写入 / 可删除</strong>三项。只勾「可读取」会出现能看文件、下载文件，但上传一直失败。</span>
        </div>
        <div class="field">
          <label>操作员密码</label>
          <input v-model="form.password" class="input" type="password" autocomplete="new-password"
            :placeholder="info?.settings?.hasPassword ? '已保存，留空表示不修改' : '请输入'" />
        </div>
        <div class="field">
          <label>加速域名（可选）</label>
          <input v-model="form.domain" class="input" spellcheck="false" placeholder="cdn.example.com" />
          <span class="hint">绑定到该服务的自定义域名。公开服务填写后可生成不带签名的分享直链；私有服务留空即可，读写与下载都走 REST API。<strong>只填主机名</strong>，不要带 <code>http://</code> 或路径。</span>
        </div>
        <div class="field">
          <label>根路径（可选）</label>
          <div class="root-row">
            <input v-model="form.prefix" class="input" spellcheck="false" placeholder="留空 = 服务根目录" />
            <button class="btn btn-sm" type="button" :disabled="!canBrowse" @click="pickerOpen = true">
              <Icon name="folderOpen" :size="14" />浏览选择
            </button>
            <button v-if="form.prefix" class="btn btn-sm" type="button" @click="form.prefix = ''">清空</button>
          </div>
          <span class="hint">指定服务里的某个文件夹作为网盘根目录：网盘只显示该文件夹下的内容，上传也写进这里，云端其余文件完全不受影响。留空表示直接用服务根目录。</span>
          <span v-if="!canBrowse" class="hint">填好服务名与操作员名后，即可浏览云端已有的文件夹。</span>
        </div>
        <div class="field">
          <label>网盘内挂载路径</label>
          <input v-model="form.mountPath" class="input" spellcheck="false" placeholder="/uss" />
          <span class="hint">云端存储挂在本地的子路径下，侧边栏会同时显示「本地存储」与「又拍云存储」。默认 <code>/uss</code>；填 <code>/</code> 会自动改为 <code>/uss</code>，避免本地文件被云端遮住。</span>
        </div>
      </div>

      <details class="adv-block" :open="advanced">
        <summary>
          <Icon name="settings" :size="15" />
          <span class="adv-title">更多选项</span>
          <span class="adv-count">公开服务 · 自定义 API 域名 · HTTPS</span>
          <Icon name="chevronDown" :size="15" class="adv-caret" />
        </summary>
        <div class="adv-body">
          <div class="field">
            <label>REST API 域名（可选）</label>
            <input v-model="form.apiDomain" class="input" spellcheck="false" placeholder="v0.api.upyun.com" />
            <span class="hint">特殊线路 / 专线接入才需要修改，留空使用又拍云官方 API 域名。</span>
          </div>
          <label class="cos-check"><input v-model="form.publicAccess" type="checkbox" /><span>公开服务（直链不带签名）</span></label>
          <label class="cos-check" style="margin-top:10px"><input v-model="form.secure" type="checkbox" /><span title="只影响下载、预览与直链生成；上传直传始终走 HTTPS（浏览器契约，无法用 HTTP）">下载与预览使用 HTTPS</span></label>
          <label class="cos-check" style="margin-top:10px"><input v-model="verify" type="checkbox" /><span>保存前先验证连接</span></label>
        </div>
      </details>

      <div class="pw-actions" style="margin-top:14px">
        <button class="btn" type="button" :disabled="busy || testing" @click="onTest">
          <Icon name="refresh" :size="15" />{{ testing ? '测试中…' : '测试连接' }}
        </button>
        <span v-if="testMsg.text" class="hint test-result" :class="testMsg.type">
          {{ testMsg.text }}
          <em v-if="testMsg.detail" class="test-diag">{{ testMsg.detail }}</em>
        </span>
        <span v-else class="hint">测试会用当前填写的内容，在「根路径」目录写入并删除一个临时探测文件，验证读取 / 写入 / 删除三项权限，不需要先保存。</span>
      </div>

      <div v-if="info?.configured" class="settings-danger-zone">
        <div>
          <strong>移除网页配置</strong>
          <p class="hint">删除保存在本机的 USS 配置，回退到安装时的配置。不会删除云端文件。</p>
        </div>
        <button class="btn btn-danger" type="button" :disabled="busy" @click="onRemove">
          <Icon name="trash" :size="15" />{{ confirmRemove ? '确认移除？' : '移除配置' }}
        </button>
      </div>
    </template>

    <RootPathPicker :open="pickerOpen" provider="uss" :draft="payload()" :initial="form.prefix"
      @close="pickerOpen = false" @select="onPickRoot" />
  </div>
</template>
