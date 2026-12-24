<script setup>
/** PromptDialog —— 通用「输入」对话框，重命名 / 新建文件夹 / 输密码 / 加密等场景复用。 */
import { ref, watch, nextTick } from 'vue'
import Modal from './Modal.vue'
import Icon from './Icon.vue'

const props = defineProps({
  open: Boolean,
  title: { type: String, default: '输入' },
  label: { type: String, default: '' },
  value: { type: String, default: '' },
  placeholder: { type: String, default: '' },
  type: { type: String, default: 'text' },  // text | password | textarea
  confirmText: { type: String, default: '确定' },
  hint: { type: String, default: '' },
  icon: { type: String, default: 'edit' },
  busy: Boolean,
  wide: Boolean,
  error: { type: String, default: '' }
})
const emit = defineEmits(['submit', 'close'])
const draft = ref(props.value)
const input = ref(null)

watch(() => props.open, async opened => {
  if (opened) {
    draft.value = props.value
    await nextTick()
    input.value?.focus()
  }
})
watch(() => props.value, v => { draft.value = v })

function submit() { emit('submit', draft.value) }
</script>

<template>
  <Modal :open="open" :title="title" :icon="icon" :wide="wide" @close="emit('close')">
    <div class="field">
      <label v-if="label">{{ label }}</label>
      <textarea v-if="type === 'textarea'" ref="input" v-model="draft" class="input" rows="14"
                :placeholder="placeholder" spellcheck="false" style="font-family:var(--mono);font-size:var(--fs-sm)" />
      <input v-else ref="input" v-model="draft" class="input" :type="type" :placeholder="placeholder"
             @keydown.enter.prevent="submit" />
    </div>
    <p v-if="hint" class="hint">{{ hint }}</p>
    <p v-if="error" class="login-error">{{ error }}</p>
    <template #footer>
      <button class="btn" @click="emit('close')">取消</button>
      <button class="btn btn-primary" :disabled="busy || !draft.trim()" @click="submit">
        <Icon name="check" :size="16" />{{ busy ? '处理中…' : confirmText }}
      </button>
    </template>
  </Modal>
</template>
