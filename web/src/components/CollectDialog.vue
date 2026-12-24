<script setup>
/**
 * CollectDialog —— 新建 / 编辑「文件收集」任务对话框。
 * 设置名称、目标目录（DirectoryPicker）、有效期、访问码、单文件上限；
 * props.item 为 null 表示新建，否则编辑既有任务。
 */
import { ref, reactive, watch } from 'vue'
import Modal from './Modal.vue'
import Icon from './Icon.vue'
import DirectoryPicker from './DirectoryPicker.vue'
import { collectsApi } from '../api/index.js'
import { toast, friendlyError } from '../composables/useToast.js'

const props = defineProps({
  open: Boolean,
  /** 传 null 表示新建，传记录表示编辑 */
  item: { type: Object, default: null }
})
const emit = defineEmits(['close', 'saved'])

const form = reactive({
  name: '',
  description: '',
  path: '/',
  requireCode: false,
  code: '',
  expireMode: 'forever',
  expireDays: 7,
  expireDate: '',
  maxSize: ''
})
const error = ref('')
const busy = ref(false)
const pickerOpen = ref(false)

const CODE_ALPHABET = '23456789abcdefghjkmnpqrstuvwxyz'
const randomCode = (len = 4) => Array.from({ length: len }, () => CODE_ALPHABET[Math.floor(Math.random() * CODE_ALPHABET.length)]).join('')

/** 打开时按「新建 / 编辑」重置表单；编辑态不预填访问码原文，留空表示保持不变。 */
watch(() => props.open, open => {
  if (!open) return
  error.value = ''
  const it = props.item
  Object.assign(form, {
    name: it?.name || '',
    description: it?.description || '',
    path: it?.path || '/',
    requireCode: !!it?.requireCode,
    code: '',
    expireMode: it?.expireMode || 'forever',
    expireDays: it?.expireDays || 7,
    expireDate: '',
    maxSize: it?.maxSize ? String(Math.round(it.maxSize / 1024 / 1024)) : ''
  })
})

async function submit() {
  if (busy.value) return
  error.value = ''
  if (!form.name.trim()) { error.value = '请填写收集名称'; return }
  if (!form.path.trim()) { error.value = '请选择文件存放的文件夹'; return }
  if (form.expireMode === 'date' && !form.expireDate) { error.value = '请选择到期日期'; return }
  busy.value = true
  const payload = {
    name: form.name.trim(),
    description: form.description.trim(),
    path: form.path,
    requireCode: form.requireCode,
    expireMode: form.expireMode,
    expireDays: form.expireDays,
    expireDate: form.expireDate,
    maxSize: form.maxSize === '' ? null : Number(form.maxSize)
  }
  // 编辑态只有主动填了新码才提交，避免空值把原访问码覆盖成随机值
  if (form.requireCode && form.code.trim()) payload.code = form.code.trim()
  if (!props.item && form.requireCode) payload.code = form.code.trim()
  try {
    const saved = props.item
      ? await collectsApi.update(props.item.id, payload)
      : await collectsApi.create(payload)
    toast.success(props.item ? '收集任务已更新' : '收集任务已创建，可在列表中复制链接')
    emit('saved', saved)
    emit('close')
  } catch (err) {
    error.value = friendlyError(err)
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <Modal :open="open" :title="item ? '编辑收集任务' : '新建收集任务'" icon="inbox" @close="emit('close')">
    <div class="collect-form">
      <section class="collect-sec">
        <h3 class="collect-sec-title">基本信息</h3>

        <div class="field">
          <label for="collect-name">收集名称</label>
          <input id="collect-name" v-model="form.name" class="input" maxlength="60"
                 placeholder="例如：2026 年供应商资质收集" />
        </div>

        <div class="field">
          <label for="collect-desc">收集说明<span class="field-tag">访客可见</span></label>
          <textarea id="collect-desc" v-model="form.description" class="input collect-textarea" rows="2" maxlength="500"
                    placeholder="写清需要提交哪些材料、文件如何命名、截止时间" />
          <span class="hint">访客打开链接后会先看到这段说明。</span>
        </div>
      </section>

      <section class="collect-sec">
        <h3 class="collect-sec-title">存放与权限</h3>

        <div class="field">
          <label>存放文件夹</label>
          <div class="collect-path-row">
            <span class="collect-path" :title="form.path">
              <Icon name="folder" :size="15" /><em>{{ form.path === '/' ? '根目录' : form.path }}</em>
            </span>
            <button class="btn btn-sm" @click="pickerOpen = true"><Icon name="folderOpen" :size="15" />选择</button>
          </div>
          <span class="hint">提交的文件直接存入该文件夹，同名文件自动改名，不会覆盖已有内容。</span>
        </div>

        <div class="field">
          <label class="collect-check sf-toggle">
            <input v-model="form.requireCode" type="checkbox" @change="form.requireCode || (form.code = '')">
            <span class="sf-switch" />
            <span class="collect-check-text">
              <strong>要求访问码</strong>
              <em>适合发在群聊或公开渠道的链接，只有拿到访问码的人才能提交。</em>
            </span>
          </label>
          <div v-if="form.requireCode" class="collect-code-row">
            <input v-model="form.code" class="input" maxlength="8"
                   :placeholder="item ? `留空沿用原访问码（当前 ${item.code}）` : '留空自动生成，也可自定义 2~8 位字母或数字'"
                   @input="form.code = form.code.replace(/[^A-Za-z0-9]/g, '')">
            <button class="btn" title="随机生成一个访问码" @click="form.code = randomCode()"><Icon name="refresh" :size="15" />随机</button>
          </div>
        </div>
      </section>

      <section class="collect-sec">
        <h3 class="collect-sec-title">有效期与限制</h3>

        <div class="collect-pair">
          <div class="field">
            <label>有效期</label>
            <div class="collect-expire">
              <select v-model="form.expireMode" class="input">
                <option value="forever">长期有效</option>
                <option value="days">按天数</option>
                <option value="date">到指定日期</option>
              </select>
              <div v-if="form.expireMode === 'days'" class="collect-expire-sub">
                <input v-model.number="form.expireDays" class="input" type="number" min="1" max="3650" />
                <span class="collect-expire-unit">天后停止</span>
              </div>
              <input v-else-if="form.expireMode === 'date'" v-model="form.expireDate" class="input" type="date" />
            </div>
            <span class="hint">到期自动停止收件。</span>
          </div>

          <div class="field">
            <label for="collect-size">单个文件上限（MB）</label>
            <input id="collect-size" v-model="form.maxSize" class="input" type="number" min="1" placeholder="留空沿用站点设置" />
            <span class="hint">仅限制单个文件，不限份数。</span>
          </div>
        </div>
      </section>
    </div>

    <p v-if="error" class="collect-error">{{ error }}</p>

    <template #footer>
      <button class="btn" @click="emit('close')">取消</button>
      <button class="btn btn-primary" :disabled="busy" @click="submit">
        <Icon name="check" :size="16" />{{ busy ? '保存中…' : (item ? '保存修改' : '创建收集') }}
      </button>
    </template>

    <DirectoryPicker :open="pickerOpen" :start-path="form.path" title="选择文件存放位置"
                     @confirm="p => { form.path = p; pickerOpen = false }" @close="pickerOpen = false" />
  </Modal>
</template>
