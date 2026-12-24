<script setup>
import { computed, onMounted, ref } from 'vue'
import FileTypeIcon from './FileTypeIcon.vue'
import Icon from './Icon.vue'
import ConfirmDialog from './ConfirmDialog.vue'
import { filesApi } from '../api/index.js'
import { toast, friendlyError } from '../composables/useToast.js'
import { formatBytes } from '../utils/fileEntries.js'
import { formatDateTime } from '../utils/datetime.js'

const emit = defineEmits(['changed'])
const items = ref([])
const days = ref(30)
const selected = ref([])
const pending = ref([])
const busy = ref(false)
const loading = ref(false)
const error = ref('')
const total = computed(() => items.value.reduce((n, item) => n + item.size, 0))
const checked = computed(() => items.value.filter(item => selected.value.includes(item.id)))
const name = item => item.path.split('/').pop()
const originalDir = item => item.path.slice(0, item.path.lastIndexOf('/')) || '/'
const expiring = item => item.expiresAt && item.expiresAt - Date.now() <= 3 * 86400000
function remaining(item) {
  if (!item.expiresAt) return '永久保留'
  const left = Math.ceil((item.expiresAt - Date.now()) / 86400000)
  return left > 0 ? '剩余 ' + left + ' 天' : '待清理'
}

async function load() {
  if (loading.value) return
  loading.value = true
  error.value = ''
  try {
    const data = await filesApi.trash()
    items.value = data.items
    days.value = data.days
    selected.value = []
  } catch (err) { error.value = friendlyError(err) }
  finally { loading.value = false }
}

async function run(action, rows) {
  if (busy.value || !rows.length) return
  busy.value = true
  try {
    const { results } = await filesApi.trashAction(action, rows.map(r => r.id))
    if (action === 'restore') {
      const renamed = results.filter((path, i) => path !== rows[i].path).length
      toast.success('已恢复 ' + rows.length + ' 项' + (renamed ? '，其中 ' + renamed + ' 项已自动改名' : ''))
    } else toast.success('已彻底删除 ' + rows.length + ' 项')
  } catch (err) { toast.error(friendlyError(err)) }
  finally {
    emit('changed')
    pending.value = []
    await load()
    busy.value = false
  }
}
onMounted(load)
defineExpose({ load })
</script>

<template>
  <section class="share-page bin">
    <header class="bin-top">
      <h2>回收站</h2>
      <span class="stats">{{ items.length }} 项 · {{ formatBytes(total) }}</span>
      <button class="btn btn-sm clear" :disabled="busy || loading || !!error || !items.length" @click="pending = items">
        <Icon name="trash" :size="15" />清空回收站
      </button>
      <div class="note"><Icon name="clock" :size="15" />
        <span>{{ days ? '删除 ' + days + ' 天后自动清理' : '文件永久保留' }}。恢复到原目录时，重名文件会自动改名。</span>
      </div>
    </header>
    <p v-if="error">{{ error }} <button class="btn btn-sm" @click="load">重试</button></p>
    <p v-else-if="loading" class="empty">正在加载…</p>
    <p v-else-if="!items.length" class="empty"><Icon name="trash" :size="34" />回收站为空</p>
    <fieldset v-else :disabled="busy" aria-label="回收站文件">
      <div class="bin-row head" :class="{ picked: selected.length }">
        <input id="bin-all" type="checkbox" aria-label="全选" :checked="selected.length === items.length"
          :indeterminate="!!selected.length && selected.length < items.length"
          @change="selected = $event.target.checked ? items.map(r => r.id) : []">
        <template v-if="selected.length">
          <label for="bin-all">已选 {{ selected.length }} 项</label>
          <div class="ops">
            <button @click="run('restore', checked)"><Icon name="rotate" :size="15" />恢复</button>
            <button class="purge" @click="pending = checked"><Icon name="trash" :size="15" />彻底删除</button>
          </div>
        </template>
        <template v-else>
          <label for="bin-all">文件名称</label>
          <span class="dir">原位置</span><span class="size">大小</span>
          <span class="time">删除时间</span><span class="ttl">保留期限</span><span class="actions">操作</span>
        </template>
      </div>
      <div v-for="item in items" :key="item.id" class="bin-row entry" :class="{ picked: selected.includes(item.id) }">
        <input :id="'bin-' + item.id" v-model="selected" type="checkbox" :value="item.id" :aria-label="'选择 ' + name(item)">
        <label class="info" :for="'bin-' + item.id">
          <FileTypeIcon :is-dir="item.isDir" :name="name(item)" :size="32" />
          <span class="details"><strong :title="name(item)">{{ name(item) }}</strong>
            <small :title="originalDir(item)">原位置 {{ originalDir(item) }}</small>
          </span>
        </label>
        <span class="dir" :title="originalDir(item)">{{ originalDir(item) }}</span>
        <span class="size">{{ formatBytes(item.size) }}</span>
        <span class="time">{{ formatDateTime(item.deletedAt) }}</span>
        <span class="ttl" :class="{ urgent: expiring(item) }" :title="item.expiresAt ? formatDateTime(item.expiresAt) + ' 到期' : ''">{{ remaining(item) }}</span>
        <div class="ops">
          <button @click="run('restore', [item])"><Icon name="rotate" :size="15" />恢复</button>
          <button class="purge" @click="pending = [item]"><Icon name="trash" :size="15" />彻底删除</button>
        </div>
      </div>
    </fieldset>
    <ConfirmDialog :open="!!pending.length" title="确认彻底删除" :message="'将永久删除 ' + pending.length + ' 个项目，无法恢复。'"
      :items="pending.map(r => r.path + ' · ' + formatDateTime(r.deletedAt))" confirm-text="彻底删除" danger :busy="busy"
      @confirm="run('purge', pending)" @close="pending = []" />
  </section>
</template>

<style scoped>
.bin { container-type: inline-size; }
.bin-top, .note, .info, .ops { display: flex; align-items: center; gap: 10px; }
.bin-top { flex-wrap: wrap; margin-bottom: 18px; }
h2 { font-size: 19px; margin: 0; }
.stats, .note, .head, small { color: var(--text-muted); font-size: var(--fs-sm); }
.stats { padding: 4px 9px; background: var(--surface-3); border-radius: 20px; }
.clear { margin-left: auto; }
.clear:enabled:hover { color: var(--danger); border-color: currentColor; }
.note { width: 100%; gap: 7px; line-height: 1.6; }
.note svg, .info > :first-child { flex-shrink: 0; }
fieldset, .empty { background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius); box-shadow: var(--shadow-sm); margin: 0; }
fieldset { min-width: 0; padding: 0; overflow: hidden; }
.bin-row {
  display: grid; align-items: center; gap: 16px; padding: 0 18px;
  grid-template-columns: 16px minmax(0, 2fr) minmax(0, 1fr) 90px 154px 100px 176px;
  font-variant-numeric: tabular-nums;
}
.head { min-height: 44px; background: var(--surface-2); }
.head.picked { grid-template-columns: 16px 1fr auto; color: var(--primary); }
.entry { min-height: 68px; border-top: 1px solid var(--border); font-size: var(--fs-md); }
.entry:hover { background: var(--surface-hover); }
.bin-row.picked { background: var(--primary-soft); }
input { width: 16px; height: 16px; margin: 0; accent-color: var(--primary); }
input, label { cursor: pointer; }
.details, .info { min-width: 0; }
strong, small, .dir { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
small { display: none; margin-top: 4px; }
.entry :is(.dir, .size, .time) { color: var(--text-soft); font-size: var(--fs-sm); }
.ttl { justify-self: start; }
.entry .ttl { font-size: var(--fs-sm); color: var(--primary); background: var(--primary-soft); border-radius: 20px; padding: 4px 9px; }
.entry .urgent { color: var(--danger); background: var(--danger-soft); }
.ops, .actions { justify-self: end; }
.actions { padding-right: 6px; }
.ops { gap: 4px; }
.ops button {
  appearance: none; border: 0; background: transparent; box-shadow: none;
  display: inline-flex; align-items: center; gap: 5px;
  padding: 8px; border-radius: var(--radius-sm); cursor: pointer;
  font: inherit; font-size: var(--fs-sm); color: var(--primary); white-space: nowrap;
  transition: background-color .15s ease;
}
.ops button:focus-visible { outline: 2px solid currentColor; outline-offset: 1px; }
.ops button:disabled { opacity: .5; cursor: wait; }
.ops button:enabled:hover { background: var(--primary-soft); }
.ops .purge { color: var(--danger); }
.ops .purge:enabled:hover { background: var(--danger-soft); }
.empty { display: grid; justify-items: center; gap: 12px; padding: 12vh 0; color: var(--text-muted); }
@container (max-width: 950px) {
  .bin-row { grid-template-columns: 16px minmax(0, 1fr) 78px 148px 94px 176px; gap: 10px; padding-inline: 12px; }
  .dir { display: none; }
  small { display: block; }
}
@container (max-width: 720px) {
  .head, .entry { grid-template-columns: 16px minmax(0, 1fr) auto; }
  .head :is(.size, .time, .ttl, .actions) { display: none; }
  .entry { padding-block: 14px; row-gap: 8px; }
  .entry .time { grid-column: 1 / 3; }
  .entry .time::before { content: '删除于 '; }
  .entry .ttl { justify-self: end; }
  .entry .ops { grid-column: 1 / -1; }
}
@container (max-width: 390px) {
  .head .ops button { padding-inline: 4px; }
  .bin-top { gap: 6px; }
  .stats { padding-inline: 5px; }
  .entry .time::before { content: ''; }
  .entry .ttl { padding-inline: 5px; }
  .entry .size { font-size: 12px; }
}
</style>
