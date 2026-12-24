<script setup>
/** ToastHost —— 全局轻提示容器，订阅 composables/useToast 的 reactive 列表统一渲染。 */
import { toasts, dismiss } from '../composables/useToast.js'
import Icon from './Icon.vue'

const iconFor = type => ({ success: 'check', error: 'close', warn: 'info', info: 'info' }[type] || 'info')
</script>

<template>
  <div class="toast-host">
    <div v-for="t in toasts" :key="t.id" :class="['toast', t.type]">
      <span class="toast-icon"><Icon :name="iconFor(t.type)" :size="15" /></span>
      <span style="flex:1">{{ t.message }}</span>
      <button class="icon-btn" style="width:22px;height:22px" @click="dismiss(t.id)" aria-label="关闭">
        <Icon name="close" :size="13" />
      </button>
    </div>
  </div>
</template>
