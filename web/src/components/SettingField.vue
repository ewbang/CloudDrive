<script setup>
/**
 * 单个配置项：统一渲染开关 / 下拉 / 数字 / 文本 / 多行，并显示来源与回退状态。
 * label 与控件用 useId() 绑定，hint 通过 aria-describedby 关联，满足 WCAG AA 的
 * 「表单控件必须有可访问名称」与「键盘 / 读屏可达」。id 前缀 field- 供设置搜索跳转。
 */
import { ref, useId } from 'vue'
import Icon from './Icon.vue'

const props = defineProps({
  item: { type: Object, required: true },
  modelValue: { type: [String, Number, Boolean, Array], default: '' },
  sourceLabel: { type: String, default: '' },
  sourceAccent: { type: Boolean, default: false },
  envVar: { type: String, default: '' },
  reset: { type: Boolean, default: false }
})
const emit = defineEmits(['update:modelValue', 'reset', 'undo-reset'])

const uid = useId().replace(/:/g, '')
const controlId = `sf-control-${uid}`
const hintId = `sf-hint-${uid}`
const presets = {
  'upload.maxFileSize': [['512MB'], ['1GB'], ['5GB'], ['10GB']],
  'upload.maxConcurrent': [[1], [3], [5], [8]],
  'share.tempLinkTtl': [['1h', '1 小时'], ['24h', '1 天'], ['7d', '7 天'], ['30d', '30 天']]
}

const avatarError = ref('')
const processing = ref(false)
async function chooseAvatar(event) {
  const file = event.target.files[0]
  event.target.value = ''
  if (!file) return
  avatarError.value = ''
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type) || file.size > 5 * 1024 * 1024) {
    avatarError.value = '请选择不超过 5 MB 的 JPG、PNG 或 WebP 图片'
    return
  }
  processing.value = true
  const url = URL.createObjectURL(file)
  try {
    const img = new Image()
    img.src = url
    await img.decode()
    const size = Math.min(img.naturalWidth, img.naturalHeight)
    const canvas = document.createElement('canvas')
    canvas.width = canvas.height = 160
    const ctx = canvas.getContext('2d')
    ctx.fillStyle = '#fff'
    ctx.fillRect(0, 0, 160, 160)
    ctx.drawImage(img, (img.naturalWidth - size) / 2, (img.naturalHeight - size) / 2, size, size, 0, 0, 160, 160)
    emit('update:modelValue', canvas.toDataURL('image/jpeg', 0.89))
  } catch { avatarError.value = '无法读取图片，请更换文件' }
  finally { URL.revokeObjectURL(url); processing.value = false }
}

function onText(e) { emit('update:modelValue', e.target.value) }
function onCheck(e) { emit('update:modelValue', e.target.checked) }
</script>

<template>
  <div :id="`field-${item.key}`" class="sf" :class="{ 'sf-reset': reset }">
    <div class="sf-head">
      <label class="sf-label" :for="controlId">{{ item.label }}</label>
      <span v-if="sourceLabel" class="chip" :class="{ accent: sourceAccent }">{{ sourceLabel }}</span>
      <span v-if="envVar" class="sf-env">{{ envVar }}</span>
      <button v-if="sourceAccent && !reset" class="settings-mini" type="button" @click="emit('reset')">回退此项</button>
      <button v-if="reset" class="settings-mini danger" type="button" @click="emit('undo-reset')">撤销回退</button>
    </div>

    <div v-if="reset" class="settings-reset-note">保存后将删除网页覆盖，回到默认值。</div>

    <template v-else>
      <div v-if="item.key === 'chat.avatar'" class="avatar-editor">
        <img v-if="modelValue" :src="modelValue" alt="客服头像预览">
        <span v-else><Icon name="chat" :size="26" /></span>
        <input :id="controlId" hidden type="file" accept="image/png,image/jpeg,image/webp" :disabled="processing" @change="chooseAvatar">
        <label class="btn btn-sm" :for="controlId">{{ processing ? '处理中…' : modelValue ? '更换头像' : '上传头像' }}</label>
        <button v-if="modelValue" type="button" class="btn btn-sm" :disabled="processing" @click="avatarError = ''; emit('update:modelValue', '')">恢复默认</button>
        <small v-if="avatarError" role="alert">{{ avatarError }}</small>
      </div>
      <label v-else-if="item.type === 'boolean'" class="sf-toggle" :for="controlId">
        <input :id="controlId" type="checkbox" :checked="!!modelValue"
               :aria-describedby="item.hint ? hintId : undefined" @change="onCheck" />
        <span class="sf-switch" aria-hidden="true" />
        <span class="sf-toggle-text">{{ modelValue ? (item.onText || '已开启') : (item.offText || '已关闭') }}</span>
      </label>

      <select v-else-if="item.type === 'enum'" :id="controlId" class="input" :value="modelValue"
              :aria-describedby="item.hint ? hintId : undefined" @change="onText">
        <option v-for="o in item.options" :key="o[0]" :value="o[0]">{{ o[1] }}</option>
      </select>

      <textarea v-else-if="item.type === 'textarea' || item.type === 'list'"
        :id="controlId" class="input settings-textarea" rows="4" spellcheck="false"
        :value="modelValue" :aria-describedby="item.hint ? hintId : undefined" @input="onText" />

      <input v-else-if="item.type === 'number'" :id="controlId" class="input" type="number"
        :min="item.min" :max="item.max" :value="modelValue"
        :aria-describedby="item.hint ? hintId : undefined" @input="onText" />

      <input v-else :id="controlId" class="input" spellcheck="false" :value="modelValue"
        :placeholder="item.placeholder || ''" :aria-describedby="item.hint ? hintId : undefined" @input="onText" />
    </template>

    <div v-if="!reset && presets[item.key]" class="sc-presets">
      <button v-for="[value, label] in presets[item.key]" :key="value" type="button"
        :aria-pressed="String(value) === String(modelValue)" @click="emit('update:modelValue', value)">{{ label || value }}</button>
    </div>
    <span v-if="item.hint" :id="hintId" class="hint sf-hint">{{ item.hint }}</span>
  </div>
</template>

<style scoped>
.avatar-editor { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
.avatar-editor img, .avatar-editor span { width: 60px; height: 60px; border-radius: 50%; display: grid; place-items: center; color: var(--primary); background: var(--primary-soft); }
.avatar-editor small { color: var(--danger); }
</style>
