<script setup>
import { computed, ref } from 'vue'
import Icon from './Icon.vue'
import FileTypeIcon from './FileTypeIcon.vue'
import { formatBytes } from '../utils/fileEntries.js'
import { toast } from '../composables/useToast.js'
import { rateLimitState } from '../api/client.js'

const props = defineProps({ tasks: Array, stats: Object, open: Boolean })
const emit = defineEmits(['cancel', 'retry', 'remove', 'clear', 'cancel-all', 'retry-failed', 'close'])

// 上传数千个文件时，为每个任务渲染一行会产生数千个 DOM 节点，
// 每次进度跳变都要 diff 全部节点，主线程被占满后 XHR 回调被延迟，
// 上传反而变慢。这里最多渲染 MAX_ROWS 行，优先展示进行中/失败任务，
// 其余折叠成一行汇总；完整任务队列仍在内存中正常排队。
const MAX_ROWS = 200

const collapsed = ref(false)
const statusLabel = t => ({ queued: '排队中', uploading: '上传中', done: '完成', error: '失败', canceled: '已取消' }[t.status] || t.status)

/**
 * 失败任务与原因聚合。
 * 批量上传时失败往往成片出现（断网、超出大小上限、目录无权限），
 * 所以底部不逐条罗列，而是按原因分组、按数量倒序，只展示最主要的那条，
 * 完整清单通过「复制」按钮导出，方便用户排查或贴给管理员。
 */
const failedTasks = computed(() => (props.tasks || []).filter(t => t.status === 'error'))
/** 已结束的任务数（完成 / 已取消 / 失败）：决定「清除已结束」是否可用与括号里的数字。 */
const finishedCount = computed(() => (props.tasks || [])
  .filter(t => ['done', 'canceled', 'error'].includes(t.status)).length)
const failureGroups = computed(() => {
  const groups = new Map()
  for (const t of failedTasks.value) {
    const reason = t.error || '未知原因'
    groups.set(reason, (groups.get(reason) || 0) + 1)
  }
  return [...groups.entries()]
    .map(([reason, count]) => ({ reason, count }))
    .sort((a, b) => b.count - a.count)
})
const topFailure = computed(() => failureGroups.value[0] || null)
const failureSummary = computed(() => failureGroups.value.map(g => `${g.reason} ×${g.count}`).join('\n'))

/** 把失败清单按「文件 | 原因 | 排查细节」导出到剪贴板 */
async function copyFailures() {
  const lines = [
    `共 ${failedTasks.value.length} 个文件上传失败`,
    ...failureGroups.value.map(g => `· ${g.reason} —— ${g.count} 个`),
    '',
    ...failedTasks.value.map(t => [t.relative, t.error || '未知原因', t.errorDetail].filter(Boolean).join(' | '))
  ]
  try {
    await navigator.clipboard.writeText(lines.join('\n'))
    toast.success('失败原因已复制到剪贴板')
  } catch {
    // 非 HTTPS / 无剪贴板权限时降级提示，不静默失败
    toast.error('复制失败，请稍后重试或手动记录')
  }
}

// 单行失败原因可能很长（如完整的服务端报错），悬停时给出「原因 + 排查细节」两行
const errorTitle = t => [t.error, t.errorDetail].filter(Boolean).join('\n')

const visibleTasks = computed(() => {
  const list = props.tasks || []
  if (list.length <= MAX_ROWS) return list
  // 单次遍历分桶，O(n)：上传中与失败项优先可见，其余用排队项与最近完成项补足。
  const prio = []
  const queued = []
  const rest = []
  for (const t of list) {
    if (t.status === 'uploading' || t.status === 'error') prio.push(t)
    else if (t.status === 'queued') queued.push(t)
    else rest.push(t)
  }
  const picked = prio.slice(0, MAX_ROWS)
  for (let i = 0; i < queued.length && picked.length < MAX_ROWS; i++) picked.push(queued[i])
  if (picked.length < MAX_ROWS) picked.push(...rest.slice(-(MAX_ROWS - picked.length)))
  return picked.sort((a, b) => a.id - b.id)
})

const hiddenCount = computed(() => Math.max(0, (props.tasks?.length || 0) - visibleTasks.value.length))
</script>

<template>
  <div v-if="open && tasks.length" class="upload-panel" :class="{ collapsed }">
    <div class="upload-head">
      <Icon name="cloudUpload" :size="17" style="color:var(--primary)" />
      <span>
        上传任务 <strong>{{ stats.done }}/{{ stats.total }}</strong>
        <em v-if="failedTasks.length" class="fail-count">{{ failedTasks.length }} 个失败</em>
      </span>
      <button class="icon-btn" title="重试失败项" @click="emit('retry-failed')"><Icon name="refresh" :size="15" /></button>
      <button class="icon-btn" title="全部取消" @click="emit('cancel-all')"><Icon name="pause" :size="15" /></button>
      <button class="icon-btn" :title="collapsed ? '展开' : '收起'" @click="collapsed = !collapsed">
        <Icon :name="collapsed ? 'chevronUp' : 'chevronDown'" :size="16" />
      </button>
      <button class="icon-btn" title="关闭面板" @click="emit('close')"><Icon name="close" :size="15" /></button>
    </div>
    <template v-if="!collapsed">
      <div v-if="rateLimitState.waiting" class="upload-throttle">
        <Icon name="info" :size="13" />
        <span>请求过于频繁，等待 {{ rateLimitState.waitSeconds }} 秒后继续上传</span>
      </div>
      <div class="progress"><i :style="{ width: `${Math.round(stats.progress * 100)}%` }" /></div>
      <div class="upload-list">
        <div v-for="t in visibleTasks" :key="t.id" class="upload-task" :class="{ 'is-error': t.status === 'error' }">
          <FileTypeIcon :kind="t.emptyDir ? 'folder' : ''" :name="t.relative" :size="22" />
          <div class="meta">
            <span class="name" :title="t.relative">{{ t.relative }}</span>
            <!-- 失败时必须说清「为什么失败」，而不是只标一个「失败」 -->
            <span v-if="t.status === 'error'" class="task-error" :title="errorTitle(t)">
              {{ t.error || '上传失败，原因未知' }}
            </span>
          </div>
          <span v-if="t.file" class="hint" style="white-space:nowrap">{{ formatBytes(t.file.size) }}</span>
          <span :class="['task-status', t.status]">{{ statusLabel(t) }}</span>
          <span class="pct">{{ Math.round(t.progress * 100) }}%</span>
          <template v-if="t.status === 'uploading' || t.status === 'queued'">
            <button class="icon-btn" style="width:24px;height:24px" title="取消" @click="emit('cancel', t.id)">
              <Icon name="close" :size="13" />
            </button>
          </template>
          <template v-else-if="t.status === 'error' || t.status === 'canceled'">
            <button class="icon-btn" style="width:24px;height:24px" title="重试" @click="emit('retry', t.id)">
              <Icon name="refresh" :size="13" />
            </button>
            <button class="icon-btn" style="width:24px;height:24px" title="从列表移除" @click="emit('remove', t.id)">
              <Icon name="close" :size="13" />
            </button>
          </template>
          <button v-else class="icon-btn" style="width:24px;height:24px" title="移除" @click="emit('remove', t.id)">
            <Icon name="close" :size="13" />
          </button>
        </div>
        <div v-if="hiddenCount" class="upload-more">另有 {{ hiddenCount }} 项未展开，仍在正常排队上传</div>
      </div>
      <div class="upload-foot">
        <div v-if="topFailure" class="upload-fail">
          <span class="upload-fail-text" :title="failureSummary">
            {{ failedTasks.length }} 个文件失败：{{ topFailure.reason }}<template v-if="failureGroups.length > 1"> 等 {{ failureGroups.length }} 种原因</template>
          </span>
          <button class="icon-btn" style="width:22px;height:22px;flex:none" title="复制全部失败原因" @click="copyFailures">
            <Icon name="copy" :size="13" />
          </button>
        </div>
        <span v-else style="flex:1" />
        <button class="btn btn-sm" :disabled="!finishedCount" @click="emit('clear')">
          清除已结束{{ finishedCount ? `（${finishedCount}）` : '' }}
        </button>
      </div>
    </template>
  </div>
</template>
