import { BadRequestError } from '../core/errors.js'
import { parseSize, parseDuration } from '../utils/helpers.js'

/**
 * 网页可编辑配置的单一事实源。
 * - key 采用配置中心内部的 camelCase 点路径（normalizeKeys 之后的形态）。
 * - 引导项（端口、数据目录、DB 路径、密钥）不在此列：它们决定「如何打开数据库」，
 *   必须留在 .env / config.yaml，且改端口需要重启监听，热重载无法生效。
 * - env 字段仅用于向网页展示「该值同时被环境变量设置」的来源提示。
 */
export const CONFIG_GROUPS = [
  {
    id: 'storage', title: '存储', icon: 'folder',
    hint: '挂载点由「云存储设置」管理；这里只调整本地存储的行为。',
    items: [
      { key: 'storage.followSymlinks', label: '跟随符号链接', type: 'boolean', default: false, hint: '开启后会访问目录外的软链接目标，存在越权风险。' },
      { key: 'storage.listCacheTtl', label: '目录列表缓存（秒）', type: 'number', min: 0, max: 3600, default: 0, hint: '0 = 不缓存；OSS 建议 30~60 以减少 API 调用。' }
    ]
  },
  {
    id: 'upload', title: '上传', icon: 'upload',
    items: [
      { key: 'upload.maxConcurrent', label: '并发上传数', type: 'number', min: 1, max: 16, default: 3, env: 'UPLOAD_CONCURRENT' },
      { key: 'upload.maxFileSize', label: '单文件大小上限', type: 'size', default: '1GB', env: 'MAX_UPLOAD_SIZE', hint: '支持 1GB / 512MB / 1073741824 等写法。' },
      { key: 'upload.chunkSize', label: '分块大小', type: 'size', default: '5MB', env: 'UPLOAD_CHUNK_SIZE', hint: '超过该大小的文件自动走分块断点续传。' },
      { key: 'upload.conflictStrategy', label: '同名冲突策略', type: 'enum', options: [['rename', '自动改名'], ['overwrite', '覆盖'], ['skip', '跳过']], default: 'rename', env: 'CONFLICT_STRATEGY' }
    ]
  },
  {
    id: 'gallery', title: '图片画廊', icon: 'gallery',
    items: [
      { key: 'gallery.columns', label: '列数', type: 'text', default: 'auto', hint: 'auto = 按宽度自动排布，也可填固定数字。' },
      { key: 'gallery.gap', label: '间距（px）', type: 'number', min: 0, max: 64, default: 12 },
      { key: 'gallery.thumbnailSize', label: '缩略图尺寸（px）', type: 'number', min: 64, max: 800, default: 200 },
      { key: 'gallery.radius', label: '圆角（px）', type: 'number', min: 0, max: 40, default: 8 },
      { key: 'gallery.showFilename', label: '显示文件名', type: 'boolean', default: false },
      { key: 'gallery.fit', label: '图片填充方式', type: 'enum', options: [['cover', '裁剪填满'], ['contain', '完整显示']], default: 'cover' }
    ]
  },
  {
    id: 'preview', title: '在线预览', icon: 'eye',
    items: [
      { key: 'preview.textMaxSize', label: '文本预览大小上限', type: 'size', default: '5MB', hint: '超过此大小的文本只预览开头一段。' },
      { key: 'preview.thumbnailSize', label: '缩略图边长（px）', type: 'number', min: 64, max: 1200, default: 320 },
      { key: 'preview.onlyOfficeEnabled', label: '启用 Office 在线预览', type: 'boolean', default: false, hint: '默认关闭。开启后文档服务会从本站拉取完整文件字节；使用公共文档服务时还须显式确认数据外发。' },
      {
        key: 'preview.officeEngine', label: '预览引擎', type: 'enum', default: 'onlyoffice',
        options: [['onlyoffice', 'ONLYOFFICE（自建 / 私有部署）'], ['kkfileview', 'kkFileView（自建）'], ['microsoft', '微软 Office 在线预览（公开服务）']],
        hint: 'ONLYOFFICE 提供编辑器界面与 JWT 校验，适合自建；kkFileView 只需一个服务地址，按 URL 渲染；微软公开服务无需部署，但文件地址会提交给微软。'
      },
      {
        key: 'preview.onlyOfficeUrl', label: 'Document Server 地址', type: 'text', default: 'https://office.ewbang.com',
        hint: 'ONLYOFFICE 文档服务的根地址，形如 https://office.example.com，不要带 api.js 路径。修改后立即生效，无需重启。',
        showWhen: { key: 'preview.officeEngine', in: ['onlyoffice'] }
      },
      {
        key: 'preview.kkFileViewUrl', label: 'kkFileView 服务地址', type: 'text', default: '',
        hint: 'kkFileView 的根地址，形如 http://192.168.1.10:8012，不要带 /onlinePreview 路径。该服务需要能访问本站的临时直链。',
        showWhen: { key: 'preview.officeEngine', in: ['kkfileview'] }
      },
      { key: 'preview.onlyOfficePublicUrl', label: '本站对外访问地址', type: 'text', default: '', hint: 'Document Server 用于回调和拉取文件的本站地址。留空则自动取当前请求的协议与 Host；若本机只有 localhost / 内网地址，必须填公网可达的地址，否则预览会失败。' },
      { key: 'preview.onlyOfficeAllowPublic', label: '我确认可以把文件内容交给该文档服务', type: 'boolean', default: false, hint: '公共文档服务（ewbang.com、微软在线预览、公网 kkFileView）需要勾选。未勾选时预览不会生效，也不会向第三方发送文件内容。' }
    ]
  },
  {
    id: 'security', title: '安全与限流', icon: 'lock',
    hint: '限流参数在下次请求即生效，修改后请留意是否把自己锁在外面。管理员密码请在「账户安全」中修改。',
    items: [
      { key: 'security.captchaEnabled', label: '登录图形验证码', type: 'boolean', default: true, hint: '一次性图形验证码，答案只存服务端内存，可有效阻止自动化爆破。' },
      { key: 'security.captchaAfterFailures', label: '失败几次后要求验证码', type: 'number', min: 0, max: 10, default: 0, hint: '0 = 每次登录都要求；大于 0 时同一 IP 连续失败达到该次数后才要求。' },
      { key: 'security.ipGeoLookup', label: '登录地点归属地解析', type: 'boolean', default: true, hint: '仅对公网 IP 查询第三方归属地接口（内网地址不发出请求），结果缓存 12 小时；关闭后登录日志的地点只显示「本机 / 局域网 / 未知」。' },
      { key: 'security.hiddenPatterns', label: '隐藏文件名规则', type: 'list', default: ['^\\.'], hint: '每行一条 JavaScript 正则，匹配到的文件默认隐藏。' },
      { key: 'security.allowDirectLinkHidden', label: '允许直链访问隐藏文件', type: 'boolean', default: false },
      { key: 'security.allowDirectLinkEncrypted', label: '允许直链访问加密目录', type: 'boolean', default: false },
      { key: 'security.allowPrivateEndpoints', label: '允许探测内网存储地址', type: 'boolean', default: false, hint: '默认拒绝：服务端不会向 127.0.0.1、169.254.169.254、10/172/192 私网发起存储或文档服务请求。自建 NAS / MinIO 等内网存储需显式开启。' },
      { key: 'security.requireAuthDirectLink', label: '直链也要求登录', type: 'boolean', default: true, hint: '默认开启。关闭后 /d/<路径> 可被匿名访问，且路径无法撤销，仅适合确定要对外做图床/视频源的场景。' },
      { key: 'security.rateLimitEnabled', label: '启用接口限流', type: 'boolean', default: true, hint: '关闭后普通 API 与上传不再按 IP 计数，批量上传/高频操作不会 429。登录、验证码、匿名分享与收集仍有独立限流保护；仅建议私有部署或可信网络下关闭。' },
      { key: 'security.rateLimitWindowMs', label: '限流窗口（毫秒）', type: 'number', min: 1000, max: 3600000, default: 60000 },
      { key: 'security.rateLimitMax', label: '窗口内 API 请求上限', type: 'number', min: 1, max: 100000, default: 600 },
      { key: 'security.directLinkRateMax', label: '窗口内直链请求上限', type: 'number', min: 1, max: 100000, default: 120 },
      { key: 'server.trustProxy', label: '信任反向代理', type: 'boolean', default: true, env: 'TRUST_PROXY', hint: '仅信任回环和内网代理。通过 Nginx 等代理访问时开启，并由代理覆盖转发头。直接对外提供服务时请关闭。' },
      { key: 'security.trashDays', label: '回收站保留时间', type: 'enum', options: [['7','7 天'], ['15','15 天'], ['30','30 天'], ['90','90 天'], ['0','永久保留']], default: '30', hint: '适用于已有和新删除的项目。到期后每小时自动清理，回收期间仍占用存储空间。' },
      { key: 'security.trashLocal', label: '本地存储回收站', type: 'boolean', default: true, hint: '关闭后新删除的项目将永久删除。' },
      { key: 'security.trashOss', label: '阿里云 OSS 回收站', type: 'boolean', default: true, hint: '关闭后新删除的项目将永久删除。' },
      { key: 'security.trashCos', label: '腾讯云 COS 回收站', type: 'boolean', default: true, hint: '关闭后新删除的项目将永久删除。' },
      { key: 'security.trashKodo', label: '七牛云 KODO 回收站', type: 'boolean', default: true, hint: '关闭后新删除的项目将永久删除。' },
      { key: 'security.trashUss', label: '又拍云 USS 回收站', type: 'boolean', default: true, hint: '关闭后新删除的项目将永久删除。' },
      { key: 'security.allowDeleteNonEmptyDir', label: '允许删除非空文件夹', type: 'boolean', default: true, hint: '开启后删除文件夹会连同内部所有文件与子文件夹一起删除，界面会显示连带数量并要求确认；关闭后必须先清空文件夹才能删除。' },
      { key: 'security.ticketRateMax', label: '窗口内上传票据请求上限', type: 'number', min: 1, max: 100000, default: 3000, hint: '每个文件上传会申请一张票据，额度低于文件数时批量上传会停顿等待。个人使用建议 3000 以上；仅在公网多租户场景才需要收紧。' }
    ]
  },
  {
    id: 'chat', title: '在线客服', icon: 'chat',
    items: [
      { key: 'chat.enabled', label: '启用在线客服', type: 'boolean', default: true, hint: '关闭后所有聊天入口暂停使用。' },
      { key: 'chat.name', label: '客服名称', type: 'text', default: '技术支持', hint: '显示在客户聊天页，最多 30 个字符，不影响登录用户名。' },
      { key: 'chat.avatar', label: '客服头像', type: 'text', default: '', hint: '选择 JPG、PNG 或 WebP 图片，最大 5 MB，自动居中裁剪。' },
      { key: 'chat.welcome', label: '欢迎语', type: 'textarea', default: '您好，请描述您遇到的问题。', hint: '' },
      { key: 'chat.hours', label: '会话有效期（小时）', type: 'number', default: 24, min: 1, max: 720, hint: '仅对新建的专属会话生效。' },
      { key: 'chat.fileMB', label: '单文件上限（MB）', type: 'number', default: 100, min: 1, max: 500, hint: '附件暂存在服务器本地，所有会话合计上限 2 GB。' },
      { key: 'chat.fileDays', label: '附件保留天数', type: 'number', default: 7, min: 1, max: 90, hint: '到期自动清理，重要文件请另存。' },
      { key: 'chat.days', label: '消息保留天数', type: 'number', default: 30, min: 1, max: 365, hint: '清理消息时会一起移除附件。' },
      { key: 'chat.images', label: '允许客户发送图片', type: 'boolean', default: true, hint: '支持 PNG、JPEG、GIF 和 WebP。' },
      { key: 'chat.files', label: '允许客户发送文件', type: 'boolean', default: true, hint: '' },
      { key: 'chat.sound', label: '新消息声音提醒', type: 'boolean', default: true, hint: '浏览器可能要求先与页面交互。' }
    ]
  },
  {
    id: 'share', title: '分享与直链', icon: 'link',
    items: [
      { key: 'share.tempLinkTtl', label: '临时直链默认有效期', type: 'duration', default: '24h', hint: '支持 30m / 24h / 7d 等写法。' },
      { key: 'share.qrSize', label: '二维码尺寸（px）', type: 'number', min: 64, max: 1024, default: 256 }
    ]
  }
]

export const CONFIG_ITEMS = CONFIG_GROUPS.flatMap(g => g.items.map(i => ({ ...i, group: g.id })))
export const CONFIG_ITEM_MAP = new Map(CONFIG_ITEMS.map(i => [i.key, i]))
export const EDITABLE_KEYS = new Set(CONFIG_ITEMS.map(i => i.key))

/** 只读引导项：在设置面板中展示但不允许网页修改。 */
export const BOOTSTRAP_ITEMS = [
  { key: 'adminUsername', label: '管理员用户名', hint: '账号保存在数据库中，首次安装时由 ADMIN_USERNAME 初始化。' },
  { key: 'server.port', label: '服务端口', hint: '由 .env / config.yaml 决定，修改需重启服务。' },
  { key: 'server.baseUrl', label: '站点基础路径' },
  { key: 'dataRoot', label: '本地数据根目录' },
  { key: 'metaPath', label: '旧版元数据文件（兼容）' },
  { key: 'configPath', label: '引导配置文件' },
  { key: 'dbPath', label: 'SQLite 数据库' }
]

/** 按 schema 归一化单个值；非法输入抛 BadRequestError，绝不把脏值写入数据库。 */
export function normalizeConfigValue(key, raw) {
  const item = CONFIG_ITEM_MAP.get(key)
  if (!item) throw new BadRequestError(`未知配置项: ${key}`)
  let v = raw
  switch (item.type) {
    case 'boolean':
      if (typeof v === 'string') v = v === 'true' || v === '1'
      if (typeof v !== 'boolean') throw new BadRequestError(`${item.label} 必须是布尔值`)
      return v
    case 'number': {
      const n = typeof v === 'number' ? v : Number(String(v ?? '').trim())
      if (!Number.isFinite(n) || !Number.isInteger(n)) throw new BadRequestError(`${item.label} 必须是整数`)
      if (item.min != null && n < item.min) throw new BadRequestError(`${item.label} 不能小于 ${item.min}`)
      if (item.max != null && n > item.max) throw new BadRequestError(`${item.label} 不能大于 ${item.max}`)
      return n
    }
    case 'enum': {
      const allowed = item.options.map(o => o[0])
      if (!allowed.includes(String(v))) throw new BadRequestError(`${item.label} 只能是 ${allowed.join(' / ')}`)
      return String(v)
    }
    case 'size': {
      const s = String(v ?? '').trim()
      let bytes = 0
      try { bytes = parseSize(s) } catch { /* 统一转成 400 */ }
      if (!Number.isFinite(bytes) || bytes <= 0) throw new BadRequestError(`${item.label} 格式不正确（应形如 5MB / 1GB）`)
      return s
    }
    case 'duration': {
      const s = String(v ?? '').trim()
      const seconds = parseDuration(s, 0)
      if (!Number.isFinite(seconds) || seconds <= 0) throw new BadRequestError(`${item.label} 格式不正确（应形如 30m / 24h / 7d）`)
      return s
    }
    case 'list': {
      const arr = Array.isArray(v) ? v : String(v ?? '').split(/[\r\n,]+/)
      const list = arr.map(x => String(x).trim()).filter(Boolean)
      for (const p of list) {
        try { new RegExp(p) } catch { throw new BadRequestError(`${item.label} 含无效正则: ${p}`) }
      }
      return list
    }
    case 'textarea':
      return String(v ?? '')
    case 'text': {
      let s = String(v ?? '').trim()
      if (key === 'chat.name' && (!s || [...s].length > 30)) throw new BadRequestError('客服名称应为 1 至 30 个字符')
      if (key === 'chat.avatar' && s) {
        if (s.length > 98304 || !/^data:image\/jpeg;base64,\/9j\/[A-Za-z0-9+/]+={0,2}$/.test(s)) {
          throw new BadRequestError('头像格式无效，请重新选择图片')
        }
      }
      if (item.key === 'gallery.columns' && s !== 'auto' && !/^\d+$/.test(s)) {
        throw new BadRequestError(`${item.label} 只能是 auto 或正整数`)
      }
      // 文档服务地址与本站对外地址都会被拼进 ONLYOFFICE 配置，必须是合法的 http(s) 绝对地址，
      // 否则轻则预览打不开，重则把 javascript: / 内网地址注入到前端脚本加载路径。
      if (item.key === 'preview.onlyOfficeUrl' || item.key === 'preview.onlyOfficePublicUrl') {
        s = s.replace(/\/+$/, '')
        if (!s) {
          if (item.key === 'preview.onlyOfficeUrl') throw new BadRequestError(`${item.label} 不能留空`)
          return ''
        }
        try {
          const u = new URL(s)
          if (!/^https?:$/.test(u.protocol) || !u.hostname) throw new Error('bad scheme')
        } catch {
          throw new BadRequestError(`${item.label} 必须是 http(s) 开头的完整地址，例如 https://office.example.com`)
        }
      }
      return s
    }
    default:
      throw new BadRequestError(`不支持的配置类型: ${item.type}`)
  }
}

/** 把扁平 key 写回嵌套配置对象（只允许 schema 白名单内的路径）。 */
export function setConfigValue(cfg, key, value) {
  if (!EDITABLE_KEYS.has(key)) return false
  const parts = key.split('.')
  let target = cfg
  for (const p of parts.slice(0, -1)) {
    if (!target[p] || typeof target[p] !== 'object') target[p] = {}
    target = target[p]
  }
  target[parts.at(-1)] = value
  return true
}

export function getConfigValue(cfg, key) {
  return key.split('.').reduce((o, p) => (o == null ? undefined : o[p]), cfg)
}
