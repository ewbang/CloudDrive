<script setup>
/**
 * SearchPanel —— 全局搜索浮层（Ctrl+K 唤起）。
 * 走服务端对存储的实时扫描快照按关键词检索：结果按匹配度打分排序、命中片段高亮，
 * 支持按目录范围 / 是否包含隐藏项过滤；点击结果可跳到所在目录或直接预览/下载。
 */
import { ref, computed, watch, nextTick } from 'vue'
import Icon from './Icon.vue'
import FileTypeIcon from './FileTypeIcon.vue'
import { searchApi } from '../api/index.js'
import { friendlyError } from '../composables/useToast.js'

const props = defineProps({
  open: { type: Boolean, default: false },
  currentPath: { type: String, default: '/' },
  localItems: { type: Array, default: () => [] },
  initialQuery: { type: String, default: '' },
  isPhone: { type: Boolean, default: false }
})
const emit = defineEmits(['close', 'open-item'])

const query = ref('')
const remote = ref([])
const meta = ref(null)
const loading = ref(false)
const error = ref('')
const activeIndex = ref(0)
const inputEl = ref(null)
const listEl = ref(null)

const keyword = computed(() => query.value.trim())
const needle = computed(() => keyword.value.toLowerCase())

/** 当前目录的条目来自文件列表接口，不带 parent 字段，需要自己从路径推算。 */
function parentOfPath(p) {
  const i = p.lastIndexOf('/')
  return i <= 0 ? '/' : p.slice(0, i)
}

function withMatch(item, group) {
  const idx = item.name.toLowerCase().indexOf(needle.value)
  return {
    path: item.path,
    name: item.name,
    parent: item.parent || parentOfPath(item.path),
    isDir: item.isDir,
    kind: item.kind || (item.isDir ? 'folder' : 'other'),
    sizeLabel: item.sizeLabel || '',
    matchStart: idx,
    matchLength: idx >= 0 ? needle.value.length : 0,
    group
  }
}

/** 当前目录的匹配由父级本地过滤后传入，0 延迟；全部位置的结果来自服务端，去重后接在后面。 */
const rows = computed(() => {
  if (!needle.value) return []
  const local = props.localItems
    .filter(it => it.name.toLowerCase().includes(needle.value))
    .slice(0, 6)
    .map(it => withMatch(it, 'local'))
  const seen = new Set(local.map(r => r.path))
  const remoteRows = remote.value
    .filter(it => !seen.has(it.path))
    .map(it => withMatch(it, 'remote'))
  return [...local, ...remoteRows].map((r, i) => ({ ...r, index: i }))
})
const localRows = computed(() => rows.value.filter(r => r.group === 'local'))
const remoteRows = computed(() => rows.value.filter(r => r.group === 'remote'))
const activeRow = computed(() => rows.value[activeIndex.value] || null)

const showLocal = computed(() => localRows.value.length > 0)
const showRemote = computed(() => remoteRows.value.length > 0)
const focused = computed(() => keyword.value.length > 0)

/* ---------------- 远程查询 ---------------- */
let seq = 0
let timer = null

async function runSearch(kw) {
  const my = ++seq
  try {
    const data = await searchApi.query(kw, { limit: 40 })
    if (my !== seq) return
    remote.value = data.items || []
    meta.value = data
    error.value = ''
  } catch (err) {
    if (my !== seq) return
    remote.value = []
    meta.value = null
    error.value = friendlyError(err)
  } finally {
    if (my === seq) loading.value = false
  }
}

watch(query, val => {
  clearTimeout(timer)
  const kw = val.trim()
  if (!kw) {
    seq++
    remote.value = []
    meta.value = null
    error.value = ''
    loading.value = false
    activeIndex.value = 0
    return
  }
  // 先在本地估算活跃项位置，避免防抖期间键盘选择跳空
  if (activeIndex.value >= rows.value.length) activeIndex.value = 0
  loading.value = true
  timer = setTimeout(() => runSearch(kw), 260)
})

watch(rows, list => {
  if (!list.length) { activeIndex.value = 0; return }
  if (activeIndex.value >= list.length) activeIndex.value = list.length - 1
})

/* ---------------- 打开 / 关闭 ---------------- */
watch(() => props.open, open => {
  if (!open) { clearTimeout(timer); return }
  // 从「当前目录无匹配」入口进来时会带上已输入的关键词，省去重复输入
  query.value = props.initialQuery || ''
  remote.value = []
  meta.value = null
  error.value = ''
  loading.value = false
  activeIndex.value = 0
  nextTick(() => {
    inputEl.value?.focus()
    if (query.value) inputEl.value?.setSelectionRange(query.value.length, query.value.length)
  })
})

function close() {
  clearTimeout(timer)
  seq++
  emit('close')
}

function clearQuery() {
  query.value = ''
  inputEl.value?.focus()
}

/* ---------------- 键盘交互 ---------------- */
function scrollActiveIntoView() {
  nextTick(() => {
    const node = listEl.value?.querySelector('.sp-row.active')
    node?.scrollIntoView({ block: 'nearest' })
  })
}

function move(delta) {
  const total = rows.value.length
  if (!total) return
  activeIndex.value = (activeIndex.value + delta + total) % total
  scrollActiveIntoView()
}

function choose(row = activeRow.value) {
  if (!row) return
  emit('open-item', row)
  close()
}

function onKeydown(e) {
  if (e.key === 'ArrowDown') { e.preventDefault(); move(1) }
  else if (e.key === 'ArrowUp') { e.preventDefault(); move(-1) }
  else if (e.key === 'Enter') { e.preventDefault(); choose() }
  else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close() }
}

function parentLabel(row) {
  if (row.parent === '/') return '根目录'
  return row.parent
}

defineExpose({ focusInput: () => inputEl.value?.focus() })
</script>

<template>
  <Teleport to="body">
    <Transition name="sp">
      <div v-if="open" class="sp-layer" :class="{ 'sp-phone': isPhone }" role="dialog" aria-modal="true" aria-label="全局搜索">
        <div class="sp-scrim" @click="close" />
        <div class="sp-panel" @keydown="onKeydown">
          <div class="sp-head">
            <Icon name="search" :size="18" />
            <input
              ref="inputEl"
              v-model="query"
              class="sp-input"
              type="search"
              autocomplete="off"
              spellcheck="false"
              placeholder="搜索全部文件与文件夹…"
              aria-label="搜索全部文件与文件夹" />
            <button v-if="query" class="sp-icon-btn" title="清空" @click="clearQuery"><Icon name="close" :size="14" /></button>
            <button class="sp-icon-btn sp-close" title="关闭 (Esc)" @click="close">
              <Icon name="close" :size="16" /><span class="sp-close-text">取消</span>
            </button>
          </div>

          <div ref="listEl" class="sp-body">
            <!-- 未输入：引导 -->
            <div v-if="!focused" class="sp-hint">
              <div class="sp-hint-title">搜索全部位置</div>
              <p>输入文件名或文件夹名开始搜索，支持中文与大小写不敏感，也支持简称匹配。</p>
              <div class="sp-hint-keys">
                <span><kbd>↑</kbd><kbd>↓</kbd> 选择</span>
                <span><kbd>Enter</kbd> 打开</span>
                <span><kbd>Esc</kbd> 关闭</span>
                <span><kbd>Ctrl</kbd><kbd>K</kbd> 随时唤起</span>
              </div>
            </div>

            <template v-else>
              <!-- 当前目录 -->
              <div v-if="showLocal" class="sp-group">
                <div class="sp-group-head">
                  <span>当前目录</span>
                  <span class="sp-group-sub">{{ currentPath === '/' ? '根目录' : currentPath }}</span>
                </div>
                <button
                  v-for="row in localRows" :key="`l-${row.path}`"
                  class="sp-row" :class="{ active: row.index === activeIndex }"
                  @click="choose(row)" @mouseenter="activeIndex = row.index">
                  <FileTypeIcon class="sp-row-icon" :kind="row.kind" :is-dir="row.isDir" :name="row.name" :size="30" />
                  <span class="sp-row-text">
                    <span class="sp-row-name">
                      <template v-if="row.matchStart >= 0">{{ row.name.slice(0, row.matchStart) }}<mark>{{ row.name.slice(row.matchStart, row.matchStart + row.matchLength) }}</mark>{{ row.name.slice(row.matchStart + row.matchLength) }}</template>
                      <template v-else>{{ row.name }}</template>
                    </span>
                  </span>
                  <span class="sp-row-meta">{{ row.isDir ? '文件夹' : row.sizeLabel }}</span>
                  <Icon class="sp-row-enter" name="arrowRight" :size="15" />
                </button>
              </div>

              <!-- 全部位置 -->
              <div v-if="showRemote" class="sp-group">
                <div class="sp-group-head">
                  <span>全部位置</span>
                  <span v-if="meta" class="sp-group-sub">{{ meta.total }} 个结果{{ meta.partial ? '（未扫描完）' : '' }}</span>
                </div>
                <button
                  v-for="row in remoteRows" :key="`r-${row.path}`"
                  class="sp-row" :class="{ active: row.index === activeIndex }"
                  @click="choose(row)" @mouseenter="activeIndex = row.index">
                  <FileTypeIcon class="sp-row-icon" :kind="row.kind" :is-dir="row.isDir" :name="row.name" :size="30" />
                  <span class="sp-row-text">
                    <span class="sp-row-name">
                      <template v-if="row.matchStart >= 0">{{ row.name.slice(0, row.matchStart) }}<mark>{{ row.name.slice(row.matchStart, row.matchStart + row.matchLength) }}</mark>{{ row.name.slice(row.matchStart + row.matchLength) }}</template>
                      <template v-else>{{ row.name }}</template>
                    </span>
                    <span class="sp-row-path">{{ parentLabel(row) }}</span>
                  </span>
                  <span class="sp-row-meta">{{ row.isDir ? '文件夹' : row.sizeLabel }}</span>
                  <Icon class="sp-row-enter" name="arrowRight" :size="15" />
                </button>
              </div>

              <!-- 加载骨架 -->
              <div v-if="loading && !rows.length" class="sp-skeleton">
                <div v-for="i in 4" :key="i" class="sp-skeleton-row">
                  <span class="sp-skeleton-icon" />
                  <span class="sp-skeleton-text"><i /><i /></span>
                </div>
                <p class="sp-skeleton-tip">正在检索存储，首次搜索需要扫描全部文件…</p>
              </div>

              <!-- 错误 / 空结果 -->
              <div v-else-if="error" class="sp-empty sp-empty-error">
                <Icon name="info" :size="22" />
                <p>{{ error }}</p>
              </div>
              <div v-else-if="!loading && !rows.length" class="sp-empty">
                <Icon name="search" :size="24" />
                <p>未找到名称包含「{{ keyword }}」的文件或文件夹</p>
                <span>尝试更换关键词，或确认文件是否位于当前账号可访问的范围内。</span>
              </div>
            </template>
          </div>

          <div v-if="focused" class="sp-foot">
            <span class="sp-foot-keys"><kbd>↑</kbd><kbd>↓</kbd> 选择 · <kbd>Enter</kbd> 打开 · <kbd>Esc</kbd> 关闭</span>
            <span v-if="meta" class="sp-foot-stat">
              {{ meta.cached ? '已缓存' : '实时扫描' }} {{ meta.scanned }} 项 · {{ meta.elapsed }}ms
            </span>
          </div>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>
