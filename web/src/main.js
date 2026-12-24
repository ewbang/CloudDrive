import { createApp } from 'vue'
import ChatWindow from './components/ChatWindow.vue'
import App from './App.vue'
import PublicShareView from './components/PublicShareView.vue'
import CollectPublicView from './components/CollectPublicView.vue'
import './styles/main.css'

const saved = localStorage.getItem('cd-theme')
const prefersDark = window.matchMedia?.('(prefers-color-scheme: dark)').matches
document.documentElement.dataset.theme = saved === 'dark' || (!saved && prefersDark) ? 'dark' : 'light'

/**
 * 访客页不走管理端界面：
 * - /s/<id> 分享页：凭提取码浏览与下载；
 * - /c/<id> 收集页：凭链接（可选访问码）匿名上传文件。
 * 两者都不需要登录态，单独挂轻量组件，首屏更快，也不会被弹回登录页。
 */
const shareMatch = /^\/s\/([A-Za-z0-9_-]+)\/?$/.exec(window.location.pathname)
const collectMatch = /^\/c\/([A-Za-z0-9_-]+)\/?$/.exec(window.location.pathname)

let view = App
let props = {}
if (/^\/chat\/?$/.test(window.location.pathname)) {
  document.title = '临时会话'
  view = ChatWindow
  props = { guest: true, open: true }
} else if (collectMatch) { view = CollectPublicView; props = { collectId: collectMatch[1] } }
else if (shareMatch) { view = PublicShareView; props = { shareId: shareMatch[1] } }

createApp(view, props).mount('#app')
