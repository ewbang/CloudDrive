<script setup>
import LoginArtwork from './LoginArtwork.vue'
import { ref, reactive, onMounted, nextTick } from 'vue'
import Icon from './Icon.vue'
import { authApi } from '../api/index.js'

const emit = defineEmits(['toggle-theme'])
const props = defineProps({ theme: String, onSubmit: Function })

const LAST_USERNAME_KEY = 'cd-last-username'
// 只记住用户名（非凭据），不记住密码；密码始终只存在于当前页面内存与服务端。
const username = ref(localStorage.getItem(LAST_USERNAME_KEY) || '')
const password = ref('')
const capsLock = ref(false)
function updateCaps(event) { capsLock.value = !!event.getModifierState?.('CapsLock') }
const showPassword = ref(false)
const error = ref('')
const restored = ref(false)
const busy = ref(false)
const userInput = ref(null)
const passInput = ref(null)
const captchaInput = ref(null)

// 答案只存在于服务端内存；这里只保存一次性挑战 id 与图片。
const captcha = reactive({ required: true, id: '', image: '', code: '', loading: false })

onMounted(() => {
  try {
    restored.value = sessionStorage.getItem('cd-restored') === '1'
    sessionStorage.removeItem('cd-restored')
  } catch { /* 浏览器禁用了存储 */ }
  nextTick(() => (username.value ? passInput.value : userInput.value)?.focus())
  loadCaptcha()
})

async function loadCaptcha() {
  if (captcha.loading) return
  captcha.loading = true
  captcha.code = ''
  try {
    const data = await authApi.captcha()
    captcha.required = data?.required !== false
    captcha.id = data?.id || ''
    captcha.image = data?.image || ''
  } catch {
    // 拿不到挑战时保留输入区，提交会给出明确提示；用户可点图片重试
    captcha.required = true
    captcha.image = ''
  } finally { captcha.loading = false }
}

async function submit() {
  const name = username.value.trim()
  if (!name || !password.value || busy.value || captcha.loading) return
  if (captcha.required && !captcha.code.trim()) {
    error.value = '请输入图形验证码'
    nextTick(() => captchaInput.value?.focus())
    return
  }
  busy.value = true
  error.value = ''
  try {
    await props.onSubmit({
      username: name,
      password: password.value,
      captchaId: captcha.id,
      captchaCode: captcha.code.trim()
    })
    localStorage.setItem(LAST_USERNAME_KEY, name)
    password.value = ''
    captcha.code = ''
  } catch (err) {
    error.value = err?.message || '登录未成功，请稍后重试'
    // 失败次数达到阈值后服务端会要求验证码；无论哪种失败都换一张，杜绝重放
    if (err?.code === 'CAPTCHA_REQUIRED') captcha.required = true
    await loadCaptcha()
    if (err?.code === 'CAPTCHA_INVALID' || err?.code === 'CAPTCHA_REQUIRED') {
      nextTick(() => captchaInput.value?.focus())
    }
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <div class="login-page">
    <div class="login-shell">
      <aside class="login-visual">
        <div class="brand">
          <div class="brand-logo"><Icon name="cloud" :size="24" /></div>
          <span class="brand-name">CloudDrive</span>
        </div>
        <LoginArtwork />
        <div class="login-visual-main">
          <h2>你的文件，随时可用</h2>
          <p>照片、文档和视频，随时预览，轻松分享。</p>
        </div>
      </aside>

      <div class="login-pane">
        <div class="brand login-pane-brand">
          <div class="brand-logo"><Icon name="cloud" :size="22" /></div>
          <span class="brand-name">CloudDrive</span>
        </div>
        <div class="login-head">
          <h1>欢迎回来</h1>
          <p>登录你的私人云盘</p>
        </div>

        <form @submit.prevent="submit">
          <p v-if="restored" class="oss-notice success" role="status">数据库已恢复，请使用备份中的用户名和密码登录。</p>
          <div class="field">
            <label for="user">用户名</label>
            <div class="input-wrap">
              <Icon name="user" :size="16" class="input-icon" />
              <input id="user" ref="userInput" v-model="username" class="input has-icon" type="text"
                     autocomplete="username" autocapitalize="off" spellcheck="false"
                     placeholder="请输入用户名" required />
            </div>
          </div>
          <div class="field">
            <label for="pwd">密码</label>
            <div class="input-wrap">
              <Icon name="lock" :size="16" class="input-icon" />
              <input id="pwd" ref="passInput" v-model="password" class="input has-icon has-toggle"
                     :type="showPassword ? 'text' : 'password'" autocomplete="current-password"
                     @keydown="updateCaps" @keyup="updateCaps" @blur="capsLock = false"
                     placeholder="请输入密码" required />
              <button type="button" class="pwd-toggle" :title="showPassword ? '隐藏密码' : '显示密码'"
                      :aria-label="showPassword ? '隐藏密码' : '显示密码'" @click="showPassword = !showPassword">
                <Icon :name="showPassword ? 'eyeOff' : 'eye'" :size="16" />
              </button>
            </div>
            <span v-if="capsLock" class="caps-hint" role="status">大写锁定已开启</span>
          </div>
          <div v-if="captcha.required" class="field captcha-field">
            <label for="captcha">图形验证码</label>
            <div class="captcha-row">
              <div class="input-wrap captcha-input-wrap">
                <Icon name="shield" :size="16" class="input-icon" />
                <input id="captcha" ref="captchaInput" v-model="captcha.code" class="input has-icon captcha-input"
                       type="text" maxlength="4" autocomplete="off" autocapitalize="characters"
                       spellcheck="false" placeholder="图中字符" aria-describedby="captcha-hint" />
              </div>
              <button type="button" class="captcha-img-btn" :disabled="captcha.loading"
                      title="点击换一张验证码" aria-label="点击换一张验证码" @click="loadCaptcha">
                <img v-if="captcha.image" :src="captcha.image" alt="图形验证码" draggable="false" />
                <span v-else class="captcha-placeholder"><Icon name="refresh" :size="17" /></span>
              </button>
            </div>
            <span id="captcha-hint" class="hint captcha-hint">{{ captcha.loading ? '正在加载验证码…' : captcha.image ? '点击图片换一张' : '加载失败，请点击图片重试' }}</span>
          </div>
          <div v-if="error" class="login-error" role="alert"><Icon name="info" :size="14" /><span>{{ error }}</span></div>
          <button class="btn btn-primary login-submit" :disabled="busy || captcha.loading || !username.trim() || !password">
            <span>{{ busy ? '正在登录…' : '登录' }}</span>
            <Icon :name="busy ? 'spinner' : 'arrowRight'" :size="17" />
          </button>
        </form>

      </div>
    </div>
    <button type="button" class="icon-btn login-theme-btn"
            :title="theme === 'dark' ? '切换浅色' : '切换深色'"
            :aria-label="theme === 'dark' ? '切换浅色模式' : '切换深色模式'"
            @click="emit('toggle-theme')">
      <Icon :name="theme === 'dark' ? 'sun' : 'moon'" :size="19" />
    </button>
  </div>
</template>
