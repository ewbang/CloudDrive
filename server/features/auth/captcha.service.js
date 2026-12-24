import crypto from 'node:crypto'
import fs from 'node:fs'
import { logger } from '../../core/logger.js'

/**
 * 登录图形验证码。
 *
 * 安全设计：
 * - 答案只存在于服务端进程内存，接口只回传 PNG 位图（由 sharp 把 SVG 栅格化），
 *   图片数据里没有可解析的明文字符，避免「读 SVG 源码即可拿到答案」。
 * - 挑战一次性消费：无论校验成功、失败还是过期都从内存移除/累计尝试次数，
 *   同一个 id 不能重放；每个挑战最多试 3 次。
 * - 有 TTL、数量上限与定时清理，避免被刷爆内存。
 * - 与 loginLimiter、AuthService 的失败节流叠加，形成多层爆破防护。
 */
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789' // 剔除 0/O、1/I/L 等易混淆字符
const CODE_LENGTH = 4
const TTL_MS = 3 * 60_000
const MAX_ATTEMPTS = 3
const MAX_CHALLENGES = 400
const WIDTH = 156
const HEIGHT = 50

let sharpModule
async function loadSharp() {
  if (sharpModule !== undefined) return sharpModule
  try {
    const mod = await import('sharp')
    sharpModule = mod.default || mod
  } catch {
    sharpModule = null
    logger.warn('sharp 不可用，图形验证码将降级为 SVG（自动化识别成本降低），建议安装 sharp')
  }
  return sharpModule
}

const rand = (min, max) => crypto.randomInt(min, max + 1)
const pick = () => ALPHABET[crypto.randomInt(ALPHABET.length)]

let fontsReady
/**
 * 运行环境是否具备可用字体。
 *
 * sharp 把 SVG 栅格化依赖 librsvg + fontconfig + 真实字体文件，而 node:xx-slim /
 * alpine 这类精简基础镜像默认一个字体都没有：librsvg 只会画出背景矩形、线条与噪点，
 * 文字要么消失要么变成豆腐块，用户看到的就是「验证码一片空白，没法登录」。
 * 这种失败不抛异常、日志也很安静，所以在这里做一次显式判断并降级为浏览器渲染。
 * 非 Linux 平台直接用系统字体，无需判断。
 */
function fontsAvailable() {
  if (fontsReady !== undefined) return fontsReady
  fontsReady = true
  if (process.platform === 'linux') {
    const dirs = ['/usr/share/fonts', '/usr/local/share/fonts', `${process.env.HOME || '/root'}/.fonts`]
    const found = dirs.some((dir) => {
      try { return fs.existsSync(dir) && fs.readdirSync(dir).length > 0 } catch { return false }
    })
    if (!found) {
      fontsReady = false
      logger.warn('运行环境未安装字体（fontconfig / fonts-dejavu-core），图形验证码已降级为 SVG 由浏览器渲染；' +
        '请为运行镜像安装字体后重启，以恢复服务端位图验证码')
    }
  }
  return fontsReady
}

function randomCode() {
  return Array.from({ length: CODE_LENGTH }, pick).join('')
}

/** 随机渐变背景 + 干扰线 + 噪点 + 逐字旋转变色，交给 sharp 栅格化为 PNG。 */
function buildSvg(code) {
  const hue = rand(198, 220)
  const out = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}" viewBox="0 0 ${WIDTH} ${HEIGHT}">`,
    `<defs><linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">`,
    `<stop offset="0" stop-color="hsl(${hue},72%,97%)"/>`,
    `<stop offset="1" stop-color="hsl(${(hue + 12) % 360},76%,89%)"/>`,
    `</linearGradient></defs>`,
    `<rect width="${WIDTH}" height="${HEIGHT}" rx="9" fill="url(#bg)"/>`
  ]
  for (let i = 0; i < 4; i++) {
    const y1 = rand(4, HEIGHT - 4)
    const y2 = rand(4, HEIGHT - 4)
    out.push(`<path d="M0 ${y1} Q ${rand(45, 110)} ${rand(-10, HEIGHT + 10)} ${WIDTH} ${y2}" ` +
      `fill="none" stroke="hsl(${rand(184, 245)},68%,${rand(64, 82)}%)" stroke-width="1.1" opacity="0.38"/>`)
  }
  for (let i = 0; i < 38; i++) {
    out.push(`<circle cx="${rand(2, WIDTH - 2)}" cy="${rand(2, HEIGHT - 2)}" r="${(rand(5, 11) / 10).toFixed(1)}" ` +
      `fill="hsl(${rand(184, 245)},62%,${rand(58, 82)}%)" opacity="0.3"/>`)
  }
  const step = WIDTH / (CODE_LENGTH + 0.6)
  for (let i = 0; i < code.length; i++) {
    const x = step * (i + 0.8) + rand(-3, 3)
    const y = rand(32, 38)
    const rotate = rand(-20, 20)
    const color = `hsl(${rand(207, 249)},${rand(58, 82)}%,${rand(22, 36)}%)`
    out.push(`<text x="${x}" y="${y}" text-anchor="middle" font-family="DejaVu Sans, Arial, sans-serif" ` +
      `font-size="${rand(29, 34)}" font-weight="700" fill="${color}" ` +
      `transform="rotate(${rotate} ${x} ${y})">${code[i]}</text>`)
  }
  out.push(`<path d="M0 ${rand(16, 34)} Q 78 ${rand(4, 46)} ${WIDTH} ${rand(16, 34)}" ` +
    `fill="none" stroke="rgba(30,41,90,.16)" stroke-width="1.2"/>`)
  out.push('</svg>')
  return out.join('')
}

async function render(code) {
  const svg = buildSvg(code)
  const sharp = await loadSharp()
  if (!sharp || !fontsAvailable()) {
    // 降级路径：sharp 缺失或运行环境没有字体时，直接交 SVG 给浏览器，
    // 由客户端字体渲染文字（图片里只有背景说明服务端栅格化失败，必须降级）。
    return `data:image/svg+xml;base64,${Buffer.from(svg).toString('base64')}`
  }
  const png = await sharp(Buffer.from(svg)).png().toBuffer()
  return `data:image/png;base64,${png.toString('base64')}`
}

export class CaptchaService {
  constructor() {
    this.challenges = new Map()
    this.timer = setInterval(() => this.sweep(), 30_000)
    this.timer.unref?.()
  }

  sweep() {
    const now = Date.now()
    for (const [id, rec] of this.challenges) if (rec.expiresAt <= now) this.challenges.delete(id)
  }

  async create() {
    this.sweep()
    if (this.challenges.size >= MAX_CHALLENGES) {
      const oldest = this.challenges.keys().next().value
      if (oldest) this.challenges.delete(oldest)
    }
    const id = crypto.randomBytes(18).toString('hex')
    const answer = randomCode()
    const image = await render(answer)
    this.challenges.set(id, { answer, expiresAt: Date.now() + TTL_MS, attempts: 0 })
    return { id, answer, image, expiresIn: Math.round(TTL_MS / 1000) }
  }

  /** 一次性校验；返回结果对象，调用方据此给出不同提示。 */
  verify(id, code) {
    const rec = id && this.challenges.get(id)
    if (!rec) return { ok: false, reason: 'expired' }
    if (rec.expiresAt <= Date.now()) {
      this.challenges.delete(id)
      return { ok: false, reason: 'expired' }
    }
    if (String(code ?? '').trim().toUpperCase() === rec.answer) {
      this.challenges.delete(id)
      return { ok: true, reason: 'ok' }
    }
    rec.attempts += 1
    if (rec.attempts >= MAX_ATTEMPTS) this.challenges.delete(id)
    logger.audit('auth.captcha_failed', { attempts: rec.attempts })
    return { ok: false, reason: rec.attempts >= MAX_ATTEMPTS ? 'expired' : 'invalid' }
  }

  /** 不需要验证码时丢弃前端已生成的挑战，避免内存堆积。 */
  consume(id) { if (id) this.challenges.delete(id) }

  dispose() { clearInterval(this.timer); this.challenges.clear() }
}
