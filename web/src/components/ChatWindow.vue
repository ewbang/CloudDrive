<script setup>
import { ref, computed, watch, onMounted, onBeforeUnmount, nextTick } from 'vue'
import PromptDialog from './PromptDialog.vue'
import Icon from './Icon.vue'
import { api, uploadRequest } from '../api/client.js'
import { uploadFile, filesApi } from '../api/index.js'
import { formatBytes } from '../utils/fileEntries.js'
import { formatDateTimeShort as date } from '../utils/datetime.js'
import { toast } from '../composables/useToast.js'

const props = defineProps({ guest: Boolean, open: Boolean, file: Object, directory: String })
const emit = defineEmits(['close','unread','saved','profile'])
const guest = props.guest
const role = guest ? 'guest' : 'admin'
const base = '/api/chat/' + role
const token = ref('')
const editingName = ref(false), savingName = ref(false), nameError = ref('')
const profile = ref({ name: '技术支持', avatar: '' })
const rooms = ref([]), id = ref(''), info = ref(null), messages = ref([])
const current = computed(() => rooms.value.find(r => r.id === id.value))
const search = ref(''), drafts = ref({}), composer = ref(null), history = ref(null)
const shown = computed(() => rooms.value.filter(r => (r.name+' '+(r.nickname || '')+' '+r.preview).toLowerCase().includes(search.value.trim().toLowerCase())))
const draft = computed({ get: () => drafts.value[id.value] || '', set: v => { drafts.value[id.value] = v } })
const connected = ref(false), ended = ref(false), error = ref(''), progress = ref(''), busy = ref(false)
const panel = ref(''), staged = ref(null), picker = ref(null), pickerPath = ref(''), fileInput = ref(null), imageInput = ref(null)
const more = ref(false), mobileList = ref(!guest), pictures = ref({}), zoom = ref(''), emojis = ref(false)
const prefix = () => base + '/room' + (guest ? '' : '/' + id.value)
const auth = () => guest ? { skipAuth: true, headers: { 'X-Chat-Token': token.value } } : {}
const request = (route, options = {}) => api(route, { ...auth(), ...options })
const inviteUrl = key => location.origin + '/chat#' + key
let stopped = false, connection, reconnect, refreshTimer, sequence = 0, lastUnread, sound
const preview = ref(null)
watch(zoom, src => {
  if (src) preview.value?.showModal()
  else preview.value?.close()
}, { flush: 'post' })
const pendingImages = new Set()
function report(err) { error.value = err.message || '操作失败，请重试' }
function clearImages() {
  for (const url of Object.values(pictures.value)) URL.revokeObjectURL(url)
  pictures.value = {}
  zoom.value = ''
}
function unlockSound() {
  try {
    sound ||= new AudioContext()
    if (sound.state === 'suspended') sound.resume().catch(() => {})
  } catch {}
}
function changeInvite() { location.reload() }
function chime() {
  if (document.hidden || !guest) {
    try {
      sound ||= new AudioContext()
      const tone = sound.createOscillator(), gain = sound.createGain()
      tone.frequency.value = 740
      gain.gain.value = .05
      gain.gain.exponentialRampToValueAtTime(.001, sound.currentTime + .32)
      tone.connect(gain).connect(sound.destination)
      tone.start()
      tone.stop(sound.currentTime + .33)
    } catch {}
  }
}
async function connect() {
  if (stopped || ended.value) return
  reconnect = null
  connection = new AbortController()
  try {
    const response = await request(base + '/events', { raw: true, signal: connection.signal })
    connected.value = true
    error.value = ''
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    while (!stopped) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const events = buffer.split('\n\n')
      buffer = events.pop()
      for (const event of events) {
        if (event === 'data: ready' || event === 'data: profile') {
          request(base + '/profile').then(value => { profile.value = value }).catch(report)
        }
        if (event === 'data: ended') { endGuest(); return }
        if (event.startsWith('data:')) schedule()
      }
    }
  } catch (e) {
    if (stopped) return
    if (e.status === 403) {
      if (guest) return endGuest(e.message)
      error.value = e.message
      connection = null
      return
    }
  } finally { connected.value = false }
  if (!stopped && !ended.value) reconnect = setTimeout(connect, 1600)
}
function endGuest(reason = '会话已结束或链接已过期') {
  editingName.value = false
  ended.value = true
  error.value = reason
  messages.value = []
  clearImages()
  connection?.abort()
}
function start() {
  if (guest) {
    token.value = location.hash.slice(1)
    if (!token.value) return endGuest('请使用客服发送的专属链接进入会话')
    id.value = 'guest'
  }
  connect()
}
function schedule() {
  if (refreshTimer || stopped) return
  refreshTimer = setTimeout(() => { refreshTimer = null; sync() }, 70)
}
async function sync() {
  const seq = ++sequence
  try {
    if (!guest) {
      const data = await request(base + '/rooms')
      if (seq !== sequence || stopped) return
      rooms.value = data.rooms
      const count = rooms.value.reduce((sum,r) => sum + r.unread, 0)
      if (data.sound && lastUnread !== undefined && count > lastUnread) chime()
      lastUnread = count
      emit('unread', count)
      if (!props.open) return
      if (!current.value) {
        clearImages()
        delete drafts.value[id.value]
        if (id.value) { mobileList.value = true; staged.value = null }
        readId = 0
        id.value = rooms.value[0]?.id || ''
        messages.value = []
        info.value = null
      }
    }
    if (!id.value || ended.value) return
    const data = await request(prefix())
    if (seq !== sequence || stopped || ended.value) return
    const box = history.value
    const nearBottom = !box || box.scrollHeight - box.scrollTop - box.clientHeight < 100
    const latest = data.messages.at(-1)
    const previous = messages.value.at(-1)
    if (guest && data.sound && info.value && latest?.sender === 'admin' && latest.id > (previous?.id || 0)) chime()
    info.value = data
    const first = data.messages[0]?.id
    const older = data.more && first && messages.value.some(m => m.id === first)
      ? messages.value.filter(m => m.id < first) : []
    messages.value = older.concat(data.messages)
    if (!older.length) more.value = data.more
    if (!latest) { clearImages(); more.value = false }
    await nextTick()
    if (nearBottom || !previous || (latest?.sender === role && previous.id !== latest.id)) scrollBottom()
    markRead()
  } catch (err) {
    if (seq !== sequence || stopped) return
    if (guest && err.status === 403) endGuest(err.message)
    else report(err)
  }
}
function scrollBottom() { if (history.value) history.value.scrollTop = history.value.scrollHeight }
let readId = 0
function markRead() {
  const last = messages.value.at(-1)
  if (!last || last.id <= readId || !props.open || document.hidden || mobileList.value && window.innerWidth <= 700) return
  readId = last.id
  request(prefix() + '/read', { method: 'POST', body: { id: last.id } }).catch(() => { readId = 0 })
}
async function earlier() {
  const room = id.value
  try {
    const data = await request(prefix() + '?before=' + messages.value[0].id)
    if (room !== id.value || !history.value) return
    const height = history.value.scrollHeight
    messages.value = data.messages.concat(messages.value)
    more.value = data.more
    await nextTick()
    if (history.value) history.value.scrollTop += history.value.scrollHeight - height
  } catch (err) { report(err) }
}
function select(room) {
  if (busy.value) return
  id.value = room
  readId = 0
  messages.value = []
  info.value = null
  panel.value = error.value = ''
  mobileList.value = false
  clearImages()
  sync()
}
async function copy(value) {
  try { await navigator.clipboard.writeText(value); toast.success('链接已复制') }
  catch { window.prompt('请复制聊天链接', value) }
}
async function create() {
  try {
    const room = await request(base + '/create', { method: 'POST' })
    search.value = ''
    select(room.id)
    await copy(inviteUrl(room.token))
  } catch (err) { report(err) }
}
async function saveNickname(value) {
  if (savingName.value || !editingName.value) return
  savingName.value = true
  nameError.value = ''
  try {
    const { nickname } = await request(base + '/nickname', { method: 'POST', body: { nickname: value } })
    info.value.guestName = nickname
    editingName.value = false
    schedule()
  } catch (err) { nameError.value = err.message }
  finally { savingName.value = false }
}
async function manage(action) {
  panel.value = ''
  if (busy.value || !current.value) return
  const room = current.value
  const name = action === 'rename' ? window.prompt('客户备注', room.name)?.trim() : ''
  const prompts = {
    clear: '永久清空本会话的消息和临时附件？',
    end: '结束会话并立即停用客户链接？',
    delete: `确定删除与「${room.name}」的会话吗？\n客户端链接将立即失效，聊天记录和临时附件将永久删除。已存入网盘的文件不受影响。`
  }
  if (action === 'rename' ? !name : !window.confirm(prompts[action])) return
  busy.value = true
  try {
    await request(base + '/manage/' + room.id, { method: 'POST', body: { action, name } })
    if (action === 'delete') toast.success('会话已删除')
    await sync()
  } catch (err) { report(err) }
  finally { busy.value = false }
}
async function sendText() {
  const text = draft.value.trim()
  if (!text || busy.value || !info.value?.active) return
  busy.value = true
  error.value = ''
  try {
    await request(prefix() + '/text', { method: 'POST', body: { text } })
    if (draft.value.trim() === text) draft.value = ''
    schedule()
  } catch (e) { report(e) }
  finally { busy.value = false; composer.value?.focus() }
}
async function sendFiles(files, drive = false) {
  if (busy.value || !info.value?.active || !files.length) return
  error.value = ''
  busy.value = true
  try {
    for (const file of files) {
      if (file.size > info.value.fileMB * 1048576) throw new Error('单个文件不能超过 ' + info.value.fileMB + ' MB')
      progress.value = '正在发送 ' + file.name
      const route = prefix() + '/upload'
      if (drive) {
        await request(route, { method: 'POST', body: { path: file.path } })
        staged.value = null
      } else {
        const options = auth()
        await uploadRequest(route + '?name=' + encodeURIComponent(file.name), file, {
          ...options, headers: { ...options.headers, 'Content-Type': 'application/octet-stream' },
          onProgress: (n,total) => { progress.value = file.name + ' · ' + Math.round(n * 100 / total) + '%' }
        })
      }
      schedule()
    }
  } catch (e) { report(e) }
  finally { busy.value = false; progress.value = '' }
}
function paste(e) {
  if (!e.clipboardData?.files.length) return
  e.preventDefault()
  sendFiles([...e.clipboardData.files])
}
async function browse(path) {
  try {
    const data = await filesApi.list(path)
    pickerPath.value = data.path
    picker.value = data
    panel.value = 'picker'
  } catch (err) { report(err) }
}
async function blobFor(m) {
  const res = await request(prefix() + '/file/' + m.id, { raw: true })
  return res.blob()
}
async function thumbnail(m, manual = false) {
  if (pendingImages.has(m.id) || pictures.value[m.id] || (!manual && m.bytes > 12 * 1048576)) return
  const room = id.value
  pendingImages.add(m.id)
  try {
    const blob = await blobFor(m)
    if (room === id.value && props.open && messages.value.some(row => row.id === m.id)) pictures.value[m.id] = URL.createObjectURL(blob)
  } catch (err) { if (manual) report(err) } finally { pendingImages.delete(m.id) }
}
async function attachment(m, save = false) {
  try {
    const blob = await blobFor(m)
    if (save) {
      if (!window.confirm('保存到 ' + props.directory + ' ？重名时自动改名。')) return
      const result = await uploadFile({ file: new File([blob], m.filename, { type: blob.type }), name: m.filename, path: props.directory, conflict: 'rename' })
      emit('saved', result.path)
      toast.success('已保存到 ' + result.path)
    } else {
      const link = document.createElement('a')
      link.href = URL.createObjectURL(blob)
      link.download = m.filename
      link.click()
      setTimeout(() => URL.revokeObjectURL(link.href), 30000)
    }
  } catch (err) { report(err) }
}
function escape() {
  if (zoom.value) zoom.value = ''
  else if (panel.value) panel.value = ''
  else if (!guest) emit('close')
}
watch(() => props.open, open => {
  if (!open) { clearImages(); panel.value = ''; return }
  mobileList.value = !guest
  staged.value = props.file
  error.value = ''
  if (!connection && !reconnect) connect()
  sync()
})
onMounted(() => {
  document.addEventListener('pointerdown', unlockSound, { once: true })
  if (guest) window.addEventListener('hashchange', changeInvite)
  document.addEventListener('visibilitychange', markRead)
  start()
})
onBeforeUnmount(() => {
  stopped = true
  connection?.abort()
  clearTimeout(reconnect)
  clearTimeout(refreshTimer)
  document.removeEventListener('pointerdown', unlockSound)
  window.removeEventListener('hashchange', changeInvite)
  document.removeEventListener('visibilitychange', markRead)
  clearImages()
  sound?.close()
})
</script>

<template>
  <Teleport to="body">
    <div v-if="open" class="chat-layer" :class="{ guest }" @keydown.esc.stop="escape" @keydown.stop
      @dragenter.prevent.stop @dragover.prevent.stop @drop.prevent.stop="sendFiles([...$event.dataTransfer.files])" @paste.stop="paste">
      <div class="chat-shell" :class="{ listing: mobileList }" :role="guest ? 'main' : 'dialog'" aria-label="在线客服">
        <aside v-if="!guest">
          <div class="chat-row">
            <strong class="chat-title">在线客服</strong>
            <button class="btn btn-primary btn-sm" :disabled="busy" @click="create"><Icon name="plus" :size="15"/>新建会话</button>
            <button class="icon-btn narrow" aria-label="关闭" @click="escape"><Icon name="close"/></button>
          </div>
          <input v-model="search" class="input" placeholder="搜索客户或最近消息" aria-label="搜索会话">
          <div class="rooms">
            <button v-for="r in shown" :key="r.id" :class="{ selected: r.id === id }" :disabled="busy" @click="select(r.id)">
              <span class="face"><Icon name="user" :size="19"/><i v-if="r.online && r.active"/></span>
              <span class="summary"><b>{{ r.name }}</b><small>{{ !r.active ? '已结束' : r.preview || '等待客户消息' }}</small></span>
              <span class="stamp">{{ date(r.updated).slice(11) }}<b v-if="r.unread">{{ r.unread }}</b></span>
            </button>
            <p v-if="!shown.length" class="muted">{{ rooms.length ? '没有匹配的会话' : '暂时没有会话' }}</p>
          </div>
          <small v-if="error" class="problem">{{ error }}</small>
          <button class="chat-row profile" title="编辑客服头像和名称" @click="emit('profile')">
            <span class="face"><img v-if="profile.avatar" :src="profile.avatar" alt=""><Icon v-else name="chat" :size="21"/></span>
            <span class="summary"><b>{{ profile.name }}</b><small class="status"><i :class="{ live: connected }"/>{{ connected ? '服务已连接' : '服务未连接' }}</small></span>
            <Icon name="edit" :size="16"/>
          </button>
        </aside>
        <section class="conversation">
          <header class="chat-row">
            <button v-if="!guest" class="icon-btn narrow" title="会话列表" @click="mobileList = true"><Icon name="arrowLeft"/></button>
            <span v-if="guest" class="face"><img v-if="profile.avatar" :src="profile.avatar" alt="客服头像"><Icon v-else name="chat" :size="21"/></span>
            <div class="summary">
              <b>{{ info?.name || profile.name || '在线客服' }}</b>
              <small v-if="info && !ended" class="status"><i :class="{ live: connected && info.active && info.online }"/>
                {{ !info.active ? '会话已结束' : !connected ? '正在重连…' : info.online ? '在线' : '离线，可留言' }}
                <span class="expiry"> · {{ date(info.expires) }} 到期</span>
              </small>
            </div>
            <button v-if="guest && info?.active && !ended" class="btn btn-sm nickname" @click="nameError = ''; editingName = true">
              <Icon name="edit" :size="15"/>修改昵称
            </button>
            <template v-if="!guest">
              <button v-if="current?.active" class="btn btn-sm" @click="copy(inviteUrl(current.token))"><Icon name="copy" :size="15"/>复制专属链接</button>
              <button v-if="current" class="icon-btn" title="管理会话" @click="panel = panel === 'menu' ? '' : 'menu'"><Icon name="more"/></button>
              <button class="icon-btn" aria-label="关闭客服" @click="emit('close')"><Icon name="close"/></button>
              <div v-if="panel === 'menu'" class="popup manage">
                <button @click="manage('rename')">修改客户备注</button>
                <button v-if="current?.active" @click="manage('end')">结束会话</button>
                <button @click="manage('clear')">清空聊天记录</button>
                <button class="problem" :disabled="busy" @click="manage('delete')">删除会话</button>
              </div>
            </template>
          </header>
          <div v-if="!info || ended" class="chat-empty">
            <Icon name="chat" :size="42"/>
            <strong>{{ ended ? error : guest ? error || '正在连接客服…' : '开始新会话' }}</strong>
            <template v-if="!guest">
              <p>新建会话后，将专属链接发给客户。</p>
              <button class="btn btn-primary" @click="create">新建会话并复制链接</button>
            </template>
          </div>
          <template v-else>
            <div ref="history" class="history" role="log" @click="panel = ''; emojis = false">
              <button v-if="more" class="earlier" @click="earlier">加载更早的消息</button>
              <div v-else-if="guest && info.welcome" class="welcome">
                <p>{{ info.welcome }}</p>
              </div>
              <article v-for="m in messages" :key="m.id" :class="{ mine: m.sender === role }">
                <div v-if="m.sender === 'guest'" class="byline visitor">
                  <span class="face"><Icon name="user" :size="15"/></span>
                  {{ info.guestName }}
                  <span v-if="!guest && info.nickname && info.nickname !== info.guestName">（{{ info.nickname }}）</span>
                </div>
                <div v-else-if="profile.avatar || !guest" class="byline">
                  <img v-if="profile.avatar" :src="profile.avatar" alt="">{{ profile.name }}
                </div>
                <button v-if="m.image && m.available" class="picture" :ref="el => el && thumbnail(m)"
                  aria-label="查看图片" @click="pictures[m.id] ? zoom = pictures[m.id] : thumbnail(m, true)">
                  <img v-if="pictures[m.id]" :src="pictures[m.id]" alt="聊天图片" @load="m.id === messages.at(-1)?.id && scrollBottom()">
                  <Icon v-else name="image" :size="32" />
                </button>
                <div v-else class="bubble" :class="{ attachment: m.filename }">
                  <template v-if="m.filename">
                    <template v-if="m.available">
                      <div class="chat-row"><Icon name="file" :size="19"/><span class="summary"><b :title="m.filename">{{ m.filename }}</b><small>{{ formatBytes(m.bytes) }}</small></span></div>
                      <div class="file-links"><button @click="attachment(m)">下载</button><button v-if="!guest" @click="attachment(m,true)">存入网盘</button></div>
                    </template>
                    <span v-else>{{ m.image ? '图片已过期' : m.filename + ' · 附件已过期' }}</span>
                  </template>
                  <template v-else>{{ m.text }}</template>
                </div>
                <small>{{ date(m.created).slice(5) }} {{ m.sender === role ? (info.read >= m.id ? '已读' : '未读') : '' }}</small>
              </article>
            </div>
            <div v-if="error" class="problem notice" role="alert">{{ error }} <button @click="error = ''">关闭</button></div>
            <div v-if="info.active" class="editor">
              <div class="tools">
                <button v-if="info.images" title="发送图片" :disabled="busy" @click="imageInput.click()"><Icon name="image" :size="18"/>图片</button>
                <input ref="imageInput" type="file" hidden multiple accept="image/png,image/jpeg,image/gif,image/webp" @change="sendFiles([...$event.target.files]); $event.target.value = ''">
                <button v-if="info.files" title="发送文件" :disabled="busy" @click="fileInput.click()"><Icon name="folder" :size="18"/>文件</button>
                <input ref="fileInput" type="file" hidden multiple @change="sendFiles([...$event.target.files]); $event.target.value = ''">
                <button v-if="!guest" @click="browse(directory)"><Icon name="cloud" :size="18"/>网盘文件</button>
                <button title="表情" @click="emojis = !emojis"><Icon name="smile" :size="18"/>表情</button>
                <small>{{ info.fileMB }} MB 以内</small>
              </div>
              <div v-if="emojis" class="emoji"><button v-for="e in ['🙂','👍','👌','🙏','😊','🎉','✅','🤝']" :key="e" @click="draft += e; emojis = false; composer.focus()">{{ e }}</button></div>
              <div v-if="panel === 'picker'" class="popup picker">
                <div class="chat-row"><button v-if="pickerPath !== '/'" @click="browse(picker.parent)"><Icon name="arrowLeft"/></button><b class="summary">{{ pickerPath }}</b><button @click="panel = ''">关闭</button></div>
                <button v-for="entry in picker.entries" :key="entry.path" @click="entry.isDir ? browse(entry.path) : (staged = entry, panel = '')">
                  <Icon :name="entry.isDir ? 'folder' : 'file'" :size="17"/>{{ entry.name }}
                </button>
                <small v-if="!picker.entries.length">此目录为空</small>
              </div>
              <div v-if="staged && !guest" class="chat-row staged"><span class="summary">{{ staged.name }}</span><button @click="staged = null">取消</button><button :disabled="busy" @click="sendFiles([staged], true)">发送文件</button></div>
              <textarea ref="composer" v-model="draft" maxlength="5000" aria-label="消息" placeholder="输入消息，也可以粘贴截图或拖入文件…"
                @keydown.enter.exact="!$event.isComposing && ($event.preventDefault(), sendText())" />
              <div class="send-row">
                <small>{{ progress || 'Enter 发送 · Shift + Enter 换行' }}</small>
                <button class="btn btn-primary" :disabled="busy || !draft.trim()" @click="sendText">发送 <Icon name="arrowRight" :size="16"/></button>
              </div>
            </div>
            <div v-else class="welcome">会话已结束，聊天记录仅供查看</div>
          </template>
        </section>
      </div>
    </div>
    <dialog ref="preview" class="zoom" aria-label="聊天图片预览" @cancel.prevent="zoom = ''" @click="zoom = ''" @keydown.stop>
      <img v-if="zoom" :src="zoom" alt="图片预览">
      <button aria-label="关闭图片预览" autofocus><Icon name="close" :size="22"/></button>
    </dialog>
  </Teleport>
  <PromptDialog v-if="guest" :open="editingName" title="修改昵称" label="我的昵称" :value="info?.guestName || ''"
    hint="最多 20 个字符，仅在本次会话中使用。" :busy="savingName" :error="nameError" confirm-text="保存"
    @submit="saveNickname" @close="!savingName && (editingName = false)" />
</template>

<style scoped>
.chat-layer { position: fixed; inset: 0; z-index: var(--z-modal); display: grid; place-items: center; background: #0d192d73; backdrop-filter: blur(4px); }
.chat-layer.guest { background: var(--bg); }
.chat-shell { display: flex; overflow: hidden; width: min(1080px,96vw); height: min(760px,92dvh); color: var(--text); background: var(--surface); border: 1px solid var(--border); border-radius: 18px; box-shadow: var(--shadow-lg); }
.guest .chat-shell { width: min(820px,100vw); box-shadow: var(--shadow); }
.chat-layer button:not(.btn,.icon-btn) { font: inherit; color: inherit; background: transparent; border: none; cursor: pointer; padding: 0; }
.chat-layer button:disabled { cursor: default; }
.chat-layer small, .muted, .status { font-size: var(--fs-sm); color: var(--text-muted); }
.chat-row, .status, .tools, .send-row, .tools button, .file-links { display: flex; align-items: center; gap: 9px; }
.chat-row > svg, .tools svg { flex-shrink: 0; }
aside { display: flex; flex-direction: column; width: 282px; padding: 20px 14px; border-right: 1px solid var(--border); gap: 14px; }
.chat-title { margin-right: auto; font-size: 18px; }
.rooms { overflow: auto; flex: 1; }
.rooms button:not(.btn) { display: flex; align-items: center; width: 100%; gap: 10px; padding: 13px 9px; border-radius: 10px; text-align: left; }
.rooms button:hover, .popup button:hover { background: var(--surface-hover); }
.rooms button.selected { background: var(--primary-soft); }
.chat-shell .profile { text-align: left; border-top: 1px solid var(--border); padding: 12px 5px 0; }
.face img { width: 38px; height: 38px; border-radius: 50%; }
.face:has(img) { background: transparent; }
.byline { display: flex; align-items: center; gap: 7px; color: var(--text-muted); font-size: var(--fs-sm); overflow-wrap: anywhere; }
.byline img { width: 24px; height: 24px; border-radius: 50%; }
.chat-shell .manage .problem { color: var(--danger); }
.face { display: grid; place-items: center; width: 38px; height: 38px; border-radius: 13px; color: var(--primary); background: var(--primary-soft-2); position: relative; }
i { display: inline-block; width: 8px; height: 8px; border-radius: 100%; background: var(--border-strong); }
i.live, .face i { background: #21b381; }
.visitor .face { width: 24px; height: 24px; border-radius: 50%; flex-shrink: 0; }
.mine .byline { flex-direction: row-reverse; }
.face i { position: absolute; bottom: 0; right: 0; }
.summary { min-width: 0; flex: 1; }
.summary, .summary b, .summary small, .send-row small { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.summary b, .summary small:not(.status) { display: block; }
.summary small { margin-top: 4px; }
.stamp { text-align: right; font-size: 11px; color: var(--text-muted); }
.stamp b { display: block; background: var(--danger); color: white; width: fit-content; padding: 1px 6px; border-radius: 12px; margin: 4px 0 0 auto; }
.conversation { display: flex; flex: 1; min-width: 0; flex-direction: column; background: var(--bg); }
header { position: relative; padding: 15px 20px; min-height: 68px; background: var(--surface); border-bottom: 1px solid var(--border); }
header b { font-size: 16px; }
.popup { position: absolute; z-index: 2; background: var(--surface); box-shadow: var(--shadow-lg); border: 1px solid var(--border); padding: 7px; border-radius: 12px; }
.manage { top: 58px; right: 20px; }
.chat-shell .popup button { display: flex; align-items: center; gap: 8px; border-radius: 6px; padding: 9px 14px; text-align: left; overflow-wrap: anywhere; }
.picker { left: 12px; bottom: 95%; width: min(400px,95%); max-height: 40dvh; overflow: auto; }
.picker > button { width: 100%; }
.chat-empty { margin: auto; display: grid; justify-items: center; gap: 14px; text-align: center; padding: 18px; color: var(--text-soft); }
.chat-empty strong { font-size: 18px; color: var(--text); }
.chat-empty p { margin: 0; line-height: 1.8; }
.history { overflow: auto; flex: 1; padding: 18px 24px; }
.welcome { text-align: center; padding: 14px 0; color: var(--text-soft); overflow-wrap: anywhere; }
.welcome p { white-space: pre-wrap; }
.history .earlier { display: block; margin: 0 auto 14px; color: var(--primary); }
article { display: flex; align-items: flex-start; flex-direction: column; gap: 5px; margin: 0 0 17px; }
article.mine { align-items: flex-end; }
article small { font-size: 11px; }
.bubble { white-space: pre-wrap; overflow-wrap: anywhere; max-width: 80%; background: var(--surface); border-radius: 4px 15px 15px; padding: 11px 15px; line-height: 1.65; box-shadow: var(--shadow-sm); user-select: text; }
.mine .bubble { border-radius: 15px 4px 15px 15px; }
.mine .bubble:not(.attachment) { color: white; background: #2458af; }
.attachment { width: min(280px,80%); border: 1px solid var(--border); }
.file-links { margin-top: 8px; justify-content: flex-end; color: var(--primary); font-size: 13px; }
.picture { display: block; max-width: min(320px, 80%); }
.picture img { display: block; max-width: 100%; max-height: 260px; border-radius: 12px; cursor: zoom-in; }
.zoom { position: fixed; inset: 0; margin: 0; padding: 0; border: none; width: 100vw; height: 100dvh; max-width: none; max-height: none; background: transparent; cursor: zoom-out; }
.zoom::backdrop { background: rgb(5 10 18 / 94%); }
.zoom img { display: block; width: 100%; height: 100%; object-fit: contain; }
.zoom button { position: absolute; top: max(14px, env(safe-area-inset-top)); right: 14px; display: grid; place-items: center; width: 40px; height: 40px; color: white; border: 1px solid #ffffff40; border-radius: 50%; background: #101828aa; cursor: pointer; }
.editor { background: var(--surface); border-top: 1px solid var(--border); padding: 13px 20px 16px; position: relative; }
.tools { gap: 18px; font-size: 13px; color: var(--text-soft); flex-wrap: wrap; }
.tools button { gap: 5px; }
.tools button:hover, .staged { color: var(--primary); }
.tools small { margin-left: auto; }
.emoji, .staged { margin-top: 10px; }
.emoji button { margin-right: 10px; }
.editor textarea { display: block; resize: none; width: 100%; height: 86px; padding: 14px 0 6px; border: 0; outline: none; color: var(--text); background: transparent; font: inherit; line-height: 1.6; }
.send-row { justify-content: space-between; }
.send-row button { min-width: 98px; }
.chat-shell .problem { color: var(--danger); }
.notice { padding: 8px 16px; background: var(--danger-soft); }
.narrow { display: none; }
@media (max-width: 700px) {
  .chat-layer .chat-shell { width: 100vw; height: 100dvh; border-radius: 0; border: 0; }
  .narrow { display: inline-flex; }
  aside { width: 100%; }
  .listing .conversation, .chat-shell:not(.listing) aside, .expiry, .tools small { display: none; }
  header, .history, .editor { padding: 12px; }
  .editor { padding-bottom: calc(12px + env(safe-area-inset-bottom)); }
  .editor textarea { height: 72px; font-size: 16px; }
  .tools { gap: 12px; }
  .bubble { max-width: 92%; }
  .chat-row { gap: 5px; }
}
</style>
