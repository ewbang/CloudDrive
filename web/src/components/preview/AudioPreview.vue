<script setup>
/**
 * AudioPreview —— 音频预览器（与 VideoPreview 同一思路：临时直链 + 原生 <audio> 播放）。
 */
import { ref, onMounted } from 'vue'
import Icon from '../Icon.vue'
import { tempMediaUrl } from '../../api/index.js'
import { friendlyError } from '../../composables/useToast.js'
import { formatBytes } from '../../utils/fileEntries.js'

const props = defineProps({ item: Object })
const url = ref('')
const error = ref('')

onMounted(async () => {
  try { url.value = await tempMediaUrl(props.item.path) }
  catch (err) { error.value = friendlyError(err) }
})
</script>

<template>
  <div class="preview-center" style="gap:20px">
    <div style="width:120px;height:120px;border-radius:var(--radius-lg);background:var(--primary-soft);color:var(--primary);display:grid;place-items:center">
      <Icon name="audio" :size="56" />
    </div>
    <strong style="font-size:var(--fs-lg)">{{ item.name }}</strong>
    <span class="hint">{{ formatBytes(item.size) }}</span>
    <div v-if="error" style="color:var(--danger)">{{ error }}</div>
    <audio v-else-if="url" :src="url" controls style="width:min(520px,90%)" />
    <div v-else class="spinner" />
  </div>
</template>
