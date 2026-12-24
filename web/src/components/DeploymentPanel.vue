<script setup>
/**
 * 「部署状态」体检卡。
 *
 * 把安装文档里那串检查清单搬进设置面板：协议 / 反向代理 / 密码 / 密钥 /
 * 存储空间 / 组件 / 备份。全部由后端只读接口汇总，前端只负责呈现与复制修复建议，
 * 不读取任何密钥、不改动任何配置。
 */
import { ref, computed, watch } from 'vue'
import Icon from './Icon.vue'
import { settingsApi } from '../api/index.js'
import { toast, friendlyError } from '../composables/useToast.js'
import { copyText } from '../utils/clipboard.js'
import { formatDateTime } from '../utils/datetime.js'

const props = defineProps({ active: Boolean })

const report = ref(null)
const busy = ref(false)
const error = ref('')
const expanded = ref(new Set())

const LEVEL_TEXT = { ok: '正常', warn: '建议处理', error: '需要处理' }
const LEVEL_ICON = { ok: 'checkCircle', warn: 'info', error: 'shield' }

const counts = computed(() => {
  const c = { ok: 0, warn: 0, error: 0 }
  for (const item of report.value?.checks || []) c[item.level] = (c[item.level] || 0) + 1
  return c
})

/** 本地磁盘后端的根目录：告诉用户文件在宿主机上的哪个位置。 */
const localMounts = computed(() => (report.value?.mounts || []).filter(m => m.type === 'local' && m.root))

async function copyPath(path) {
  try {
    await copyText(path)
    toast.success('路径已复制')
  } catch (err) {
    toast.error(friendlyError(err))
  }
}

async function load() {
  if (busy.value) return
  busy.value = true
  error.value = ''
  try { report.value = await settingsApi.deployment() }
  catch (err) { error.value = friendlyError(err) }
  finally { busy.value = false }
}

watch(() => props.active, open => { if (open && !report.value) load() }, { immediate: true })

function toggle(id) {
  const next = new Set(expanded.value)
  next.has(id) ? next.delete(id) : next.add(id)
  expanded.value = next
}

async function copyFix(text) {
  if (await copyText(text)) toast.success('处理建议已复制')
  else toast.warn('复制失败，请手动选中文本')
}
</script>

<template>
  <div class="settings-section-head">
    <h3>部署状态</h3>
    <p>这里检查你的网盘是否已经安全地对外可用。每一项都会说明现状，以及该怎么处理。</p>
  </div>

  <div v-if="busy && !report" class="oss-loading"><div class="spinner" /><span>正在检查部署状态…</span></div>
  <p v-if="error" class="share-error">{{ error }}</p>

  <template v-if="report">
    <div class="dep-summary">
      <div class="dep-metric">
        <span class="hint">当前访问地址</span>
        <strong>{{ report.protocol }}://{{ report.host }}</strong>
      </div>
      <div class="dep-metric">
        <span class="hint">运行模式</span>
        <strong>{{ report.nodeEnv === 'production' ? '正式运行' : '调试运行' }}</strong>
      </div>
      <div class="dep-metric">
        <span class="hint">配置版本</span>
        <strong>#{{ report.revision }}</strong>
      </div>
    </div>

    <div class="dep-counts">
      <span class="chip success">{{ counts.ok }} 项正常</span>
      <span v-if="counts.warn" class="chip accent">{{ counts.warn }} 项建议处理</span>
      <span v-if="counts.error" class="chip danger">{{ counts.error }} 项需要处理</span>
      <span class="hint">最近备份：{{ report.lastBackupAt ? formatDateTime(report.lastBackupAt) : '还没有备份' }}</span>
      <button class="btn btn-sm" type="button" :disabled="busy" @click="load">
        <Icon name="refresh" :size="14" />{{ busy ? '检测中…' : '重新检测' }}
      </button>
    </div>

    <div v-if="localMounts.length" class="settings-card dep-paths">
      <div class="dep-item-main">
        <strong>本地存储目录</strong>
        <p class="hint">
          网盘里的本地文件实际存放在这里，按路径上宿主机就能找到。
          若服务运行在容器里，显示的是容器内路径，宿主机位置由 docker-compose 的 volumes 决定（默认映射到部署目录下的 <code>clouddrive_data</code>）。
        </p>
      </div>
      <div v-for="m in localMounts" :key="m.path" class="dep-path-row">
        <code>{{ m.root }}</code>
        <span class="hint">挂载点 {{ m.path }}</span>
        <button class="btn btn-sm" type="button" @click="copyPath(m.root)">
          <Icon name="copy" :size="14" />复制
        </button>
      </div>
    </div>

    <div class="dep-list">
      <div v-for="c in report.checks" :key="c.id" class="dep-item" :class="c.level">
        <Icon :name="LEVEL_ICON[c.level] || 'info'" :size="16" />
        <div class="dep-item-main">
          <div class="dep-item-title">
            <span class="chip" :class="c.level === 'ok' ? 'success' : (c.level === 'error' ? 'danger' : 'accent')">{{ LEVEL_TEXT[c.level] || '待确认' }}</span>
            <strong>{{ c.title }}</strong>
          </div>
          <p class="hint">{{ c.detail }}</p>
        </div>
        <button v-if="c.fix" class="btn btn-sm" type="button" :aria-expanded="expanded.has(c.id)" @click="toggle(c.id)">
          {{ expanded.has(c.id) ? '收起建议' : '处理建议' }}
        </button>
        <div v-if="c.fix && expanded.has(c.id)" class="dep-fix">
          <pre>{{ c.fix }}</pre>
          <button class="btn btn-sm" type="button" @click="copyFix(c.fix)"><Icon name="copy" :size="14" />复制建议</button>
        </div>
      </div>
    </div>

    <p class="hint dep-foot">检测结果只用于提示，点「处理建议」不会改动任何设置；改完记得回来重新检测。</p>
  </template>
</template>
