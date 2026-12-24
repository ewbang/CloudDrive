<script setup>
/**
 * VideoPreview —— 视频预览器。
 * 用临时直链(tempMediaUrl)签名出可 Range 的地址交给原生 <video> 播放，支持拖拽进度；
 * 直链带时效，关闭时无需手动回收。
 */
import { ref, onMounted, onUnmounted } from 'vue'
import Icon from '../Icon.vue'
import { tempMediaUrl } from '../../api/index.js'
import { friendlyError } from '../../composables/useToast.js'

const props = defineProps({ item: Object })
const video = ref(null)
const url = ref('')
const error = ref('')
const loading = ref(true)
const rate = ref(1)
let hls = null
let flvPlayer = null

onMounted(async () => {
  try {
    const mediaUrl = await tempMediaUrl(props.item.path)
    url.value = mediaUrl
    if (props.item.kind === 'video-hls') {
      const Hls = (await import('hls.js')).default
      if (Hls.isSupported()) {
        hls = new Hls({ enableWorker: true, lowLatencyMode: false })
        hls.loadSource(mediaUrl)
        hls.attachMedia(video.value)
        hls.on(Hls.Events.ERROR, (_e, data) => { if (data.fatal) error.value = 'HLS 播放失败：' + (data.details || '未知错误') })
      } else if (video.value?.canPlayType('application/vnd.apple.mpegurl')) {
        video.value.src = mediaUrl
      } else error.value = '当前浏览器不支持 HLS 播放'
    } else if (props.item.kind === 'video-flv') {
      const flvjs = (await import('flv.js')).default
      if (flvjs.isSupported()) {
        flvPlayer = flvjs.createPlayer({ type: 'flv', url: mediaUrl, isLive: false }, { enableWorker: true })
        flvPlayer.attachMediaElement(video.value)
        flvPlayer.load()
      } else error.value = '当前浏览器不支持 FLV 播放'
    } else {
      video.value.src = mediaUrl
    }
  } catch (err) { error.value = friendlyError(err) }
  finally { loading.value = false }
})

onUnmounted(() => {
  try { hls?.destroy() } catch { /* noop */ }
  try { flvPlayer?.destroy() } catch { /* noop */ }
})

function setRate(r) {
  rate.value = r
  if (video.value) video.value.playbackRate = r
}
</script>

<template>
  <div style="display:flex;flex-direction:column;height:100%;min-height:0">
    <div style="display:flex;align-items:center;gap:7px;padding:8px 14px;border-bottom:1px solid var(--border);flex-wrap:wrap">
      <Icon name="video" :size="16" />
      <span class="hint" style="flex:1">{{ item.kind === 'video-hls' ? 'HLS · hls.js' : item.kind === 'video-flv' ? 'FLV · flv.js' : 'HTML5 video · 支持 Range 拖拽' }}</span>
      <span class="hint">倍速</span>
      <button v-for="r in [0.5, 1, 1.5, 2]" :key="r" :class="['btn', rate === r ? 'btn-primary' : '']" style="padding:4px 9px" @click="setRate(r)">{{ r }}x</button>
    </div>
    <div class="preview-center" style="background:#10151d">
      <div v-if="loading" class="spinner" style="border-top-color:#fff" />
      <div v-else-if="error" style="color:var(--danger);text-align:center;padding:20px">{{ error }}</div>
      <video v-show="!loading && !error" ref="video" class="preview-media" controls playsinline preload="metadata" style="width:100%;max-height:100%" />
    </div>
  </div>
</template>
