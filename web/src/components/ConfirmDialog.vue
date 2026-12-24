<script setup>
/** ConfirmDialog —— 通用「二次确认」对话框，删除等危险操作前复用。 */
import Modal from './Modal.vue'
import Icon from './Icon.vue'

defineProps({
  open: Boolean,
  title: { type: String, default: '确认操作' },
  message: { type: String, default: '' },
  items: { type: Array, default: () => [] },
  confirmText: { type: String, default: '确认' },
  danger: Boolean,
  busy: Boolean
})
const emit = defineEmits(['confirm', 'close'])
</script>

<template>
  <Modal :open="open" :title="title" :icon="danger ? 'trash' : 'info'" @close="emit('close')">
    <p style="margin:0 0 12px;line-height:1.7;color:var(--text-soft)">{{ message }}</p>
    <div v-if="items.length" class="confirm-list">
      <div v-for="item in items" :key="item">
        · {{ item }}
      </div>
      <div v-if="items.length > 12" class="hint">…共 {{ items.length }} 项</div>
    </div>
    <p v-if="danger" class="hint" style="color:var(--danger);margin-top:12px">此操作不可撤销，请确认后继续。</p>
    <template #footer>
      <button class="btn" @click="emit('close')">取消</button>
      <button :class="['btn', danger ? 'btn-danger' : 'btn-primary']" :disabled="busy" @click="emit('confirm')">
        <Icon :name="danger ? 'trash' : 'check'" :size="16" />{{ busy ? '处理中…' : confirmText }}
      </button>
    </template>
  </Modal>
</template>
