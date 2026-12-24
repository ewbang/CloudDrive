<script setup>
/**
 * FileExplorer —— 目录内容渲染器（纯展示 + 事件转发）。
 * 不持有任何业务状态：条目、选中、排序方向都由父组件(App.vue)通过 props 传入，
 * 用户的点击/双击/框选/右键/拖拽落目录等交互统一 emit 给父层处理，
 * 本组件只负责「网格 / 列表两种视图 + 骨架屏 + 空状态」的呈现。
 */
import { ref, computed } from 'vue'
import FileItem from './FileItem.vue'
import Icon from './Icon.vue'

const props = defineProps({
  entries: { type: Array, default: () => [] },
  view: { type: String, default: 'grid' },
  selectedPaths: { type: Array, default: () => [] },
  loading: Boolean,
  showHidden: Boolean,
  selectMode: Boolean,
  filtered: Boolean,
  sortKey: { type: String, default: 'name' },
  sortDir: { type: String, default: 'asc' }
})
const emit = defineEmits([
  'container', 'item-click', 'item-dblclick', 'item-toggle', 'item-longpress',
  'item-contextmenu', 'drop-folder', 'upload', 'new-folder', 'sort', 'select-all'
])

const root = ref(null)
function setRoot(el) {
  root.value = el
  emit('container', el)
}
const selectedSet = computed(() => new Set(props.selectedPaths))
/**
 * 表头「全选」的三态：全选 / 半选 / 未选。
 * 只统计当前可见条目（搜索过滤后的 entries），否则搜到 3 个文件时点全选
 * 会把整个目录都选上，用户完全看不出来。
 */
const allSelected = computed(() => props.entries.length > 0 && props.entries.every(e => selectedSet.value.has(e.path)))
const someSelected = computed(() => !allSelected.value && props.entries.some(e => selectedSet.value.has(e.path)))
/** 未激活时用中性排序图标，激活后显示实际方向 */
function sortIcon(key) {
  if (props.sortKey !== key) return 'sort'
  return props.sortDir === 'desc' ? 'chevronDown' : 'chevronUp'
}
const SORT_LABEL = { name: '文件名称', size: '文件大小', mtime: '修改时间' }
/** 表头列图标：给三列一个可扫读的锚点（与参考稿一致），未激活时是中性灰 */
const COL_ICON = { name: 'file', size: 'database', mtime: 'clock' }
function sortTitle(key) {
  const same = props.sortKey === key
  const next = same && props.sortDir === 'asc' ? '降序' : same ? '升序' : '排序'
  return `按${SORT_LABEL[key]}${next}`
}
</script>

<template>
  <div :ref="setRoot" class="file-explorer" tabindex="0">
    <template v-if="loading">
      <div class="skeleton-grid">
        <div v-for="n in 10" :key="n" class="skeleton-card">
          <div class="skeleton-block" style="width:52px;height:52px;border-radius:14px" />
          <div class="skeleton-block" style="width:76%;height:11px" />
          <div class="skeleton-block" style="width:42%;height:9px" />
        </div>
      </div>
    </template>

    <template v-else-if="entries.length">
      <div v-if="view === 'list'" class="list-head" data-no-select>
        <button
          class="list-check" :class="{ checked: allSelected, partial: someSelected }"
          role="checkbox" :aria-checked="allSelected ? 'true' : someSelected ? 'mixed' : 'false'"
          aria-label="全选" :title="allSelected ? '取消全选' : '全选'"
          @click="emit('select-all')">
          <Icon v-if="allSelected" name="check" :size="12" />
          <span v-else-if="someSelected" class="list-check-dash" aria-hidden="true" />
        </button>
        <span class="lh-gap" aria-hidden="true" />
        <button
          v-for="col in ['name', 'mtime', 'size']" :key="col"
          class="lh-sort" :class="[`lh-${col}`, { active: sortKey === col }]"
          :aria-pressed="sortKey === col" :title="sortTitle(col)" @click="emit('sort', col)">
          <Icon class="lh-icon" :name="COL_ICON[col]" :size="13" />
          {{ SORT_LABEL[col] }}
          <Icon class="sort-arrow" :name="sortIcon(col)" :size="12" />
        </button>
        <span class="lh-gap" aria-hidden="true" />
      </div>
      <div :class="view === 'list' ? 'file-list' : 'file-grid'">
        <FileItem
          v-for="(item, i) in entries" :key="item.path"
          :item="item" :view="view" :selected="selectedSet.has(item.path)" :select-mode="selectMode"
          @click="e => emit('item-click', e, item, i)"
          @dblclick="emit('item-dblclick', item)"
          @toggle="emit('item-toggle', item, $event)"
          @longpress="emit('item-longpress', item)"
          @contextmenu="e => emit('item-contextmenu', e, item)"
          @drop-folder="e => emit('drop-folder', item.path, Array.from(e.dataTransfer?.items || []))"
        />
      </div>
    </template>

    <div v-else class="empty-state" data-no-select>
      <div class="empty-art"><Icon :name="filtered ? 'search' : 'cloudUpload'" :size="42" /></div>
      <strong>{{ filtered ? '没有匹配的文件' : '此文件夹暂无文件' }}</strong>
      <span>{{ filtered ? '尝试更换关键词，或清空搜索条件。' : '拖拽文件到此处即可上传，也支持粘贴剪贴板中的图片。' }}</span>
      <div v-if="!filtered" class="empty-actions">
        <button class="btn btn-primary" @click="emit('upload')"><Icon name="upload" :size="16" />上传文件</button>
        <button class="btn" @click="emit('new-folder')"><Icon name="folderPlus" :size="16" />新建文件夹</button>
      </div>
    </div>
  </div>
</template>
