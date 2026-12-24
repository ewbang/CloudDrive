<script setup>
import { ref, computed, watch } from 'vue'
import Modal from './Modal.vue'
import Icon from './Icon.vue'
import { ossApi, cosApi, kodoApi, ussApi } from '../api/index.js'
import { friendlyError } from '../composables/useToast.js'

/**
 * 根路径选择器：像文件管理器一样逐层浏览云存储上已有的文件夹，
 * 选中某一层就把它写回配置的「根路径」。
 *
 * 浏览走的是「当前表单里的凭据」（未保存也能用），因此不必先保存配置。
 * 只列当前一层的子目录与文件数，不递归、不读内容。
 */
const props = defineProps({
  open: Boolean,
  provider: { type: String, default: 'oss' },
  /** 当前表单值，作为浏览时的凭据来源 */
  draft: { type: Object, default: () => ({}) },
  /** 当前已配置的根路径，打开时定位到它 */
  initial: { type: String, default: '' }
})
const emit = defineEmits(['close', 'select'])

const APIS = { oss: ossApi, cos: cosApi, kodo: kodoApi, uss: ussApi }
const TITLES = {
  oss: '选择阿里云 OSS 根路径',
  cos: '选择腾讯云 COS 根路径',
  kodo: '选择七牛云 KODO 根路径',
  uss: '选择又拍云 USS 根路径'
}

const path = ref('')
const dirs = ref([])
const files = ref(0)
const truncated = ref(false)
const loading = ref(false)
const error = ref('')
let seq = 0

const title = computed(() => TITLES[props.provider] || '选择根路径')
const segments = computed(() => path.value.split('/').filter(Boolean))

async function load(target) {
  const p = String(target || '').replace(/^\/+|\/+$/g, '')
  const my = ++seq
  path.value = p
  loading.value = true
  error.value = ''
  try {
    const r = await APIS[props.provider].browse({ ...props.draft, path: p })
    if (my !== seq) return   // 连点「进入」时只认最后一次响应
    dirs.value = r?.dirs || []
    files.value = Number(r?.files) || 0
    truncated.value = !!r?.truncated
  } catch (err) {
    if (my !== seq) return
    dirs.value = []
    files.value = 0
    error.value = friendlyError(err)
  } finally {
    if (my === seq) loading.value = false
  }
}

watch(() => props.open, open => {
  if (!open) return
  dirs.value = []
  error.value = ''
  load(props.initial || '')
}, { immediate: true })

function go(target) { load(target) }

function up() {
  const segs = segments.value.slice(0, -1)
  load(segs.join('/'))
}

function enter(child) { load(child) }

function choose(target) {
  emit('select', String(target || '').replace(/^\/+|\/+$/g, ''))
  emit('close')
}
</script>

<template>
  <Modal :open="open" :title="title" icon="folderOpen" wide @close="$emit('close')">
    <div class="rp-body">
      <div class="rp-bar">
        <button class="btn btn-sm" type="button" :disabled="!path || loading" @click="up">
          <Icon name="arrowLeft" :size="14" />上一级
        </button>
        <div class="rp-crumbs">
          <button class="rp-crumb" :class="{ current: !path }" type="button" @click="go('')">
            <Icon name="drive" :size="13" />存储桶根目录
          </button>
          <template v-for="(seg, i) in segments" :key="i">
            <Icon name="chevronRight" :size="12" class="rp-sep" />
            <button class="rp-crumb" :class="{ current: i === segments.length - 1 }" type="button"
              @click="go(segments.slice(0, i + 1).join('/'))">{{ seg }}</button>
          </template>
        </div>
        <button class="icon-btn" type="button" :disabled="loading" title="刷新" @click="load(path)">
          <Icon name="refresh" :size="15" />
        </button>
      </div>

      <div class="rp-list">
        <div v-if="loading" class="rp-state"><div class="spinner" /><span>正在读取目录…</span></div>
        <div v-else-if="error" class="rp-state error">
          <Icon name="info" :size="16" />
          <span>{{ error }}</span>
        </div>
        <template v-else>
          <div v-for="d in dirs" :key="d.path" class="rp-item" @dblclick="enter(d.path)">
            <Icon name="folder" :size="16" />
            <button class="rp-name" type="button" @click="enter(d.path)">{{ d.name }}</button>
            <button class="rp-use" type="button" @click.stop="choose(d.path)">用这个</button>
          </div>
          <div v-if="!dirs.length" class="rp-state">
            <Icon name="folderOpen" :size="18" />
            <span>
              {{ path ? '这个文件夹下没有子文件夹' : '存储桶根目录下没有子文件夹' }}<template v-if="files">，但有 {{ files }} 个文件</template>。
              你可以直接选当前这一层，上传与新建文件夹都会写进这里。
            </span>
          </div>
        </template>
      </div>

      <p v-if="truncated" class="hint">子文件夹超过 500 个，只显示了前一部分；用上面的面包屑或「进入」逐层定位更准确。</p>
      <p class="hint">只列当前一层的文件夹，不读取文件内容。选中后，网盘里只会显示这个文件夹下的内容，上传也会写进这里。</p>
    </div>

    <template #footer>
      <button v-if="path" class="btn" type="button" @click="choose('')">用存储桶根目录</button>
      <button class="btn" type="button" @click="$emit('close')">取消</button>
      <button class="btn btn-primary" type="button" :disabled="loading || !!error" @click="choose(path)">
        {{ path ? `用「${segments[segments.length - 1]}」` : '用存储桶根目录' }}
      </button>
    </template>
  </Modal>
</template>
