<script>
/* 模块级共享：多个弹窗叠加时，Esc 只作用于最上层 */
const modalStack = []
</script>

<script setup>
import { watch, onUnmounted } from 'vue'
import Icon from './Icon.vue'

const props = defineProps({
  open: Boolean, title: String, wide: Boolean, xwide: Boolean,
  icon: { type: String, default: 'document' }
})
const emit = defineEmits(['close'])

const id = Symbol('modal')
function onKey(e) {
  if (e.key === 'Escape' && modalStack[modalStack.length - 1] === id) emit('close')
}
watch(() => props.open, opened => {
  const i = modalStack.indexOf(id)
  if (opened && i < 0) { modalStack.push(id); document.addEventListener('keydown', onKey) }
  else if (!opened && i >= 0) { modalStack.splice(i, 1); if (!modalStack.length) document.removeEventListener('keydown', onKey) }
}, { immediate: true })
onUnmounted(() => {
  const i = modalStack.indexOf(id)
  if (i >= 0) modalStack.splice(i, 1)
  if (!modalStack.length) document.removeEventListener('keydown', onKey)
})
</script>

<template>
  <Teleport to="body">
    <div v-if="open" class="modal-backdrop" @mousedown.self="emit('close')">
      <div class="modal" :class="{ wide, xwide }" role="dialog" aria-modal="true" :aria-label="title">
        <div class="modal-header">
          <span class="modal-header-icon"><Icon :name="icon" :size="17" /></span>
          <span>{{ title }}</span>
          <button class="icon-btn" aria-label="关闭" @click="emit('close')"><Icon name="close" :size="18" /></button>
        </div>
        <div class="modal-body"><slot /></div>
        <div class="modal-footer"><slot name="footer" /></div>
      </div>
    </div>
  </Teleport>
</template>
