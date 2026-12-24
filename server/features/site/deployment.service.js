/**
 * 部署状态体检：把「部署检查清单」产品化成设置面板里的一张只读卡片。
 *
 * 设计约束：
 *  • 全程只读、同步，不写库、不触发配置热重载、不启动任何监听；
 *  • 绝不下发 JWT/SHARE 密钥、管理员密码哈希、云存储 AccessKey —— 只回布尔与可读文案；
 *  • 运行时状态都经 ctx 注入（router / auth / ossSettings / cosSettings / backup），
 *    因此可以在不打开数据库、不启动 Express 的情况下单独构造并打印报告。
 */
import { getConfig, getRevision } from '../../config/index.js'

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000
const OK_FIX = '保持现状即可'
const NGINX_HEADERS = [
  'proxy_set_header Host $host;',
  'proxy_set_header X-Forwarded-Proto $scheme;',
  'proxy_set_header X-Forwarded-Host $host;'
].join('\n')

// 与 config/index.js 的 buildAuth() 判定保持一致：占位串、过短值都等同于「没固定」。
const MIN_SECRET_LENGTH = 16
const SECRET_PLACEHOLDERS = new Set([
  'please-change-this-secret', 'please-change-this-too',
  'replace-with-a-long-random-secret', 'replace-with-another-long-random-secret',
  'changeme', 'change-me', 'secret'
])

function fixedSecret(raw) {
  const v = String(raw || '').trim()
  if (!v || v.length < MIN_SECRET_LENGTH || SECRET_PLACEHOLDERS.has(v.toLowerCase())) return false
  return true
}

/** 兼容 Express 的 req.get() 与只带 headers 的 mock 请求。 */
function header(req, name) {
  if (!req) return null
  const v = typeof req.get === 'function' ? req.get(name) : undefined
  const raw = v ?? req.headers?.[name]
  if (raw === undefined || raw === null || raw === '') return null
  return String(raw).trim() || null
}

/** X-Forwarded-Proto 可能是 "https, http"，只取第一个用于比对。 */
function firstProto(value) {
  if (!value) return null
  return String(value).split(',')[0].trim().toLowerCase() || null
}

function hostName(value) {
  if (!value) return ''
  const s = String(value).trim()
  const bracket = /^\[([^\]]+)\](?::\d+)?$/.exec(s)
  if (bracket) return bracket[1].toLowerCase()
  return s.replace(/:\d+$/, '').toLowerCase()
}

function isLocalHost(value) {
  return /^(localhost|127\.0\.0\.1|0\.0\.0\.0|::1)$/i.test(hostName(value))
}

/** 不可用原因来自适配器，可能夹带 SDK 异常里的长串，统一脱敏后再下发。 */
function safeReason(reason) {
  const s = String(reason || '').slice(0, 160).replace(/[A-Za-z0-9+/=_-]{24,}/g, '***').trim()
  return s || '暂时无法访问'
}

function toTime(value) {
  if (value == null || value === '') return 0
  const n = Number(value)
  if (Number.isFinite(n) && n > 0) return n
  const d = Date.parse(String(value))
  return Number.isFinite(d) ? d : 0
}

/** 最近一次备份时间（ISO 字符串）：overview 为主，快照列表兜底。 */
function backupTime(ctx) {
  let max = 0
  try {
    const ov = ctx?.backup?.overview?.()
    for (const b of (Array.isArray(ov?.backups) ? ov.backups : [])) {
      max = Math.max(max, toTime(b?.createdAt))
    }
  } catch { /* 备份服务未就绪时按「从未备份」处理 */ }
  if (!max) {
    try {
      const snap = ctx?.backup?.snapshots?.()
      for (const it of (Array.isArray(snap?.items) ? snap.items : [])) {
        max = Math.max(max, toTime(it?.createdAt ?? it?.mtime ?? it?.mtimeMs ?? it?.time ?? it?.date))
      }
    } catch { /* 同上 */ }
  }
  return max > 0 ? new Date(max).toISOString() : null
}

/** 未用到某云存储时不打扰用户；用到了却缺组件才提示。 */
function sdkCheck(id, label, installed, used) {
  if (installed) {
    return {
      id, level: 'ok', title: `${label}组件已安装`,
      detail: `你用到的${label}连接组件已经就绪。`, fix: OK_FIX
    }
  }
  if (used) {
    return {
      id, level: 'warn', title: `${label}组件还没装好`,
      detail: `你挂载了${label}，但服务里缺少对应的连接组件，这个空间会一直连不上。`,
      fix: `重新部署时把${label}的连接组件装上，装好后再回来看这一条；如果打算只用本地存储，也可以在设置里移除这个挂载。`
    }
  }
  return {
    id, level: 'ok', title: `暂未使用${label}`,
    detail: `你没有挂载${label}，暂时不需要它的连接组件。`, fix: OK_FIX
  }
}

export class DeploymentService {
  constructor(ctx) { this.ctx = ctx }

  /** 同步生成体检报告；req 为 Express 请求（需要 protocol 与 host / x-forwarded-* 头）。 */
  report(req) {
    const ctx = this.ctx || {}
    const cfg = getConfig() || {}
    const protocol = String(req?.protocol || 'http')
    const host = header(req, 'host') || ''
    const forwardedProto = header(req, 'x-forwarded-proto')
    const forwardedHost = header(req, 'x-forwarded-host')
    const fp = firstProto(forwardedProto)

    const trustProxy = !!(cfg.server && cfg.server.trustProxy)
    const nodeEnv = String(cfg.nodeEnv || process.env.NODE_ENV || 'production')
    const port = Number(cfg.server?.port ?? process.env.PORT ?? 5052)
    const dataRoot = String(cfg.dataRoot || './data')

    const secrets = {
      jwtFixed: fixedSecret(cfg.auth?.jwtSecret),
      shareFixed: fixedSecret(cfg.auth?.shareSecret)
    }

    let pw = {}
    try { pw = ctx.auth?.passwordInfo?.() || {} } catch { pw = {} }
    const password = { weak: !!pw.weak, isDefault: !!pw.isDefault }

    let ossInstalled = false
    let cosInstalled = false
    try { ossInstalled = !!ctx.ossSettings?.get?.()?.sdkInstalled } catch { /* 服务未就绪按未安装处理 */ }
    try { cosInstalled = !!ctx.cosSettings?.get?.()?.sdkInstalled } catch { /* 同上 */ }
    const sdk = { oss: ossInstalled, cos: cosInstalled }

    let rawMounts = []
    try { rawMounts = ctx.router?.mountDetails?.() || ctx.router?.mountList?.() || [] } catch { rawMounts = [] }
    const mounts = (Array.isArray(rawMounts) ? rawMounts : []).map(m => ({
      path: String(m?.path || '/'),
      type: String(m?.type || 'local'),
      // 本地后端带上磁盘根目录，便于用户在宿主机上定位文件；云端后端没有这个概念
      root: m?.type === 'local' ? String(m?.root || '') : '',
      available: m?.available !== false,
      reason: m?.available === false ? safeReason(m?.reason) : '在线'
    }))

    const lastBackupAt = backupTime(ctx)
    const checks = []

    // 1) 加密协议 / 反代协议一致性
    const mismatch = !!fp && fp !== protocol.toLowerCase()
    const bothHttp = protocol.toLowerCase() === 'http' && (!fp || fp === 'http')
    if (mismatch || bothHttp) {
      checks.push({
        id: 'transport', level: 'warn', title: '当前连接的加密状态不正常',
        detail: mismatch
          ? '服务识别到的连接协议和反向代理转发过来的不一致，可能导致登录失败、分享地址出错，建议让两边保持一致。'
          : '你正在用不加密的连接打开网盘，密码和文件内容在传输中可能被同一网络里的其他人看到。',
        fix: '给你的网盘启用 HTTPS，并在反向代理里补上这几行后重新加载代理配置：\n' + NGINX_HEADERS
      })
    } else {
      checks.push({
        id: 'transport', level: 'ok', title: '连接已加密且协议一致',
        detail: '你通过加密连接访问，代理传来的协议也和服务识别到的一致。', fix: OK_FIX
      })
    }

    // 2) TRUST_PROXY 未开启
    if (!trustProxy) {
      checks.push({
        id: 'trustProxy', level: 'warn', title: '还没有信任反向代理的转发信息',
        detail: '如果你是通过反向代理访问的，服务会把所有人当成来自本机，登录保护和访问记录可能不准；如果你是直接打开服务的，这一条可以忽略。',
        fix: '在「账号与安全」中开启「信任反向代理」，让服务信任代理的转发信息，并确认代理里加了：\n' + NGINX_HEADERS
      })
    } else {
      checks.push({
        id: 'trustProxy', level: 'ok', title: '已信任反向代理',
        detail: '你已经开启了对反向代理的信任，服务能正确识别代理传来的真实来源。', fix: OK_FIX
      })
    }

    // 3) Host 是本机地址
    if (isLocalHost(host) || isLocalHost(forwardedHost)) {
      checks.push({
        id: 'host', level: 'warn', title: '你正在用本机地址访问',
        detail: 'localhost、127.0.0.1 这类地址只有这台机器自己能打开，发给别人的分享链接会打不开，其它设备也访问不了。',
        fix: '改用你打算长期使用的域名或局域网地址打开网盘；如果用域名，记得在反向代理里加上：\nproxy_set_header Host $host;'
      })
    } else {
      checks.push({
        id: 'host', level: 'ok', title: '访问地址正常',
        detail: '你使用的地址可以正常用于访问和分享。', fix: OK_FIX
      })
    }

    // 4) 运行模式
    if (nodeEnv !== 'production') {
      checks.push({
        id: 'nodeEnv', level: 'warn', title: '服务还没切到正式运行模式',
        detail: '你现在是调试模式，部分安全保护会放宽，也更容易显示内部信息；正式长期使用时建议切过去。',
        fix: '在部署设置里把 NODE_ENV 设为 production，保存后重新部署一次让它生效。'
      })
    } else {
      checks.push({
        id: 'nodeEnv', level: 'ok', title: '已运行在正式模式',
        detail: '你的服务已经运行在正式模式，安全保护都已开启。', fix: OK_FIX
      })
    }

    // 5) 默认 / 弱密码
    if (password.isDefault) {
      checks.push({
        id: 'password', level: 'error', title: '你还在使用默认登录密码',
        detail: '默认密码别人一猜就中，任何能打开这个页面的人都能直接登录、看到你的全部文件，请立刻改掉。',
        fix: '打开「账户安全」，把登录密码换成一个只有你知道、足够长的新密码。'
      })
    } else if (password.weak) {
      checks.push({
        id: 'password', level: 'warn', title: '登录密码强度偏低',
        detail: '你现在的密码比较短或太常见，容易被猜中，建议换一个更长、更不一样的。',
        fix: '打开「账户安全」，改成 12 位以上、混合字母数字和符号的新密码。'
      })
    } else {
      checks.push({
        id: 'password', level: 'ok', title: '登录密码已符合要求',
        detail: '你没有在使用默认密码，密码强度也达标。', fix: OK_FIX
      })
    }

    // 6) JWT / SHARE 密钥未固定
    if (!secrets.jwtFixed || !secrets.shareFixed) {
      const missing = [
        !secrets.jwtFixed ? '登录密钥（JWT_SECRET）' : null,
        !secrets.shareFixed ? '分享密钥（SHARE_SECRET）' : null
      ].filter(Boolean).join('、')
      checks.push({
        id: 'secrets', level: 'warn', title: '登录和分享的密钥还没固定',
        detail: `未检测到有效的${missing}。`,
        fix: '检查配置数据库、站点加密密钥和启动日志。'
      })
    } else {
      checks.push({
        id: 'secrets', level: 'ok', title: '访问密钥已固定',
        detail: '登录与分享签名密钥已加密保存在数据库中，重启后继续使用。', fix: OK_FIX
      })
    }

    // 7) 云存储挂载离线
    const offline = mounts.filter(m => !m.available)
    if (offline.length) {
      checks.push({
        id: 'mounts', level: 'error', title: '有存储空间现在连不上',
        detail: `你挂载的 ${offline.map(m => m.path).join('、')} 目前无法访问，里面的文件暂时打不开，多半是连接信息过期或网络不通。`,
        fix: '打开对应的云存储设置，重新核对连接信息并测试连接，确认服务能联网后再回来看这一条。'
      })
    } else {
      checks.push({
        id: 'mounts', level: 'ok', title: '所有存储空间都在线',
        detail: '你挂载的存储空间现在都能正常访问。', fix: OK_FIX
      })
    }

    // 8/9) OSS / COS SDK 未安装
    checks.push(sdkCheck('sdkOss', '阿里云存储', sdk.oss, mounts.some(m => m.type === 'oss')))
    checks.push(sdkCheck('sdkCos', '腾讯云存储', sdk.cos, mounts.some(m => m.type === 'cos')))

    // 10) 最近备份超过 7 天或从未备份
    if (!lastBackupAt) {
      checks.push({
        id: 'backup', level: 'warn', title: '你还没有做过备份',
        detail: '到现在没找到任何备份，一旦设置或数据出问题，就没法恢复到之前的状态。',
        fix: '打开「备份与迁移」，点一次「立即备份」，再把下载下来的文件存到另一个安全的地方。'
      })
    } else {
      const t = Date.parse(lastBackupAt)
      const age = Date.now() - t
      if (!Number.isFinite(t) || age > SEVEN_DAYS_MS) {
        const days = Number.isFinite(t) ? Math.floor(age / 86400000) : null
        checks.push({
          id: 'backup', level: 'warn', title: '最近一次备份已经比较久',
          detail: days !== null
            ? `你上次备份是 ${days} 天前，这期间新增的设置和分享还没被保护起来。`
            : '你最近一次备份的时间无法识别，建议现在重新备份一次。',
          fix: '打开「备份与迁移」，现在做一次备份并妥善保存。'
        })
      } else {
        checks.push({
          id: 'backup', level: 'ok', title: '备份是最新的',
          detail: '你最近 7 天内做过备份，重要数据有一份可以恢复的副本。', fix: '保持定期备份的习惯即可'
        })
      }
    }

    return {
      revision: getRevision(),
      protocol,
      host,
      forwardedProto,
      forwardedHost,
      trustProxy,
      nodeEnv,
      port,
      dataRoot,
      secrets,
      password,
      sdk,
      mounts,
      lastBackupAt,
      checks
    }
  }
}
