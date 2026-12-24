<script setup>
import { ref, computed } from 'vue'
import Icon from './Icon.vue'

const props = defineProps({ data: Object, providers: Array })
const emit = defineEmits(['select'])
const adding = ref(false)
const connected = computed(() => props.providers.filter(p => p.configured))
const available = computed(() => props.providers.filter(p => !p.configured))
function locationOf(id) {
  const info = props.data[id]
  const target = info.effective || info.settings || {}
  return [target.mountPath, target.bucket || target.service].filter(Boolean).join(' · ') || '已配置'
}
</script>

<template>
  <section>
    <div class="settings-section-head"><h3>存储空间</h3><p>查看本地目录，管理已接入的云存储。</p></div>
    <div class="sc-row"><Icon name="folder" /><div><strong>本地存储</strong><p>{{ data.bootstrap?.find(b => b.key === 'dataRoot')?.value || '未提供目录信息' }}</p></div></div>
    <button v-for="p in connected" :key="p.id" class="sc-row" @click="emit('select', p.id)">
      <Icon name="cloud" /><div><strong>{{ p.title }}</strong><p>{{ locationOf(p.id) }}</p></div>
      <span class="chip">{{ data[p.id].enabled || data[p.id].effective ? '已启用' : '草稿' }}</span>管理 ›
    </button>
    <button v-if="available.length" class="btn btn-primary sc-back" :aria-expanded="adding" @click="adding = !adding">{{ adding ? '取消添加' : '＋ 添加存储' }}</button>
    <div v-if="adding" class="settings-card"><h4>选择云存储服务</h4>
      <button v-for="p in available" :key="p.id" class="sc-row" @click="emit('select', p.id)"><Icon name="cloud" />{{ p.title }} ›</button>
    </div>
  </section>
</template>
