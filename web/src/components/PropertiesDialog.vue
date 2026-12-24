<script setup>
/** PropertiesDialog —— 展示单个文件/文件夹的属性（大小、类型、归属后端、修改时间等）。 */
import Modal from './Modal.vue'
import Icon from './Icon.vue'
import FileTypeIcon from './FileTypeIcon.vue'
import { formatBytes } from '../utils/fileEntries.js'
import { formatDateTime } from '../utils/datetime.js'
import { copyText } from '../utils/clipboard.js'
import { toast, friendlyError } from '../composables/useToast.js'

const props = defineProps({ open: Boolean, data: Object })
const emit = defineEmits(['close'])

async function copyRealPath() {
  if (!props.data?.realPath) return
  try {
    await copyText(props.data.realPath)
    toast.success('磁盘路径已复制')
  } catch (err) {
    toast.error(friendlyError(err))
  }
}
</script>

<template>
  <Modal :open="open" title="属性" icon="info" @close="emit('close')">
    <template v-if="data">
      <div class="prop-head">
        <div class="file-icon"><FileTypeIcon :kind="data.kind" :is-dir="data.isDir" :name="data.name" /></div>
        <div style="min-width:0">
          <div class="prop-name">{{ data.name }}</div>
          <div class="hint">{{ data.isDir ? '文件夹' : (data.mime || '文件') }}</div>
        </div>
      </div>
      <dl class="kv">
        <dt>路径</dt><dd>{{ data.path }}</dd>
        <dt>类型</dt><dd>{{ data.isDir ? '文件夹' : (data.extension || '文件') }}</dd>
        <dt>大小</dt><dd>{{ data.isDir ? '—' : `${formatBytes(data.size)} (${data.size} 字节)` }}</dd>
        <dt>修改时间</dt><dd>{{ formatDateTime(data.mtime) }}</dd>
        <dt>存储后端</dt><dd>{{ data.backendLabel }}</dd>
        <template v-if="data.realPath">
          <dt>磁盘位置</dt>
          <dd class="prop-path">
            <code>{{ data.realPath }}</code>
            <button class="btn btn-sm" type="button" @click="copyRealPath">
              <Icon name="copy" :size="14" />复制
            </button>
          </dd>
        </template>
        <dt>状态</dt><dd>
          <span v-if="data.locked" class="chip accent"><Icon name="lock" :size="12" />已加密</span>
          <span v-if="data.hidden" class="chip" style="margin-left:5px"><Icon name="eyeOff" :size="12" />隐藏</span>
          <span v-if="!data.locked && !data.hidden" class="chip">正常</span>
        </dd>
        <dt>在线预览</dt><dd>{{ data.previewable ? '支持' : '不支持（仅下载）' }}</dd>
      </dl>
    </template>
    <template #footer>
      <button class="btn btn-primary" @click="emit('close')">关闭</button>
    </template>
  </Modal>
</template>
