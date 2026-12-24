/**
 * Office 预览三引擎回归：状态判定、URL 构造、配置项注册。
 *
 * 为什么单独测这一层：三种引擎的差异全部集中在「谁去拉文件」和「URL 怎么拼」两件事上。
 * kkFileView 的地址要 base64 再 URL 编码（直接拼 base64 会被 query 解析截断），微软走
 * 明文 URL 编码，ONLYOFFICE 走编辑器配置——任何一处拼错都只在浏览器里表现为白屏，
 * 服务端日志干干净净，很难定位。这里用纯函数断言把它们钉住。
 *
 * 用法：node scripts/check-office-engines.mjs
 */
import {
  officePreviewState,
  kkFileViewPreviewUrl,
  microsoftPreviewUrl
} from '../server/features/office/office.service.js'
import { CONFIG_ITEM_MAP, EDITABLE_KEYS } from '../server/config/schema.js'
import { securityHeaders } from '../server/core/middleware.js'

let pass = 0
let fail = 0
function ok(name, cond, extra = '') {
  if (cond) { pass++; console.log(`  \u2713 ${name}${extra ? ' \u2014 ' + extra : ''}`) }
  else { fail++; console.log(`  \u2717 ${name}${extra ? ' \u2014 ' + extra : ''}`) }
}

const base = {
  onlyOfficeEnabled: true,
  officeEngine: 'onlyoffice',
  onlyOfficeUrl: 'https://office.example.com',
  kkFileViewUrl: '',
  onlyOfficePublicUrl: '',
  onlyOfficeAllowPublic: false
}

/* ---------- 1. ONLYOFFICE ---------- */
console.log('[1] ONLYOFFICE')
const oo = officePreviewState(base)
ok('自建服务不算第三方', oo.thirdParty === false && oo.enabled === true, JSON.stringify(oo))
ok('引擎识别正确', oo.engine === 'onlyoffice')

const ooPublic = officePreviewState({ ...base, onlyOfficeUrl: 'https://office.ewbang.com' })
ok('ewbang.com 判为第三方', ooPublic.thirdParty === true)
ok('未同意时不生效', ooPublic.enabled === false && ooPublic.needsConsent === true)
const ooAgreed = officePreviewState({ ...base, onlyOfficeUrl: 'https://office.ewbang.com', onlyOfficeAllowPublic: true })
ok('同意后可用', ooAgreed.enabled === true && ooAgreed.needsConsent === false)

/* ---------- 2. kkFileView ---------- */
console.log('\n[2] kkFileView')
const kkPrivate = officePreviewState({ ...base, officeEngine: 'kkfileview', kkFileViewUrl: 'http://192.168.1.10:8012' })
ok('内网自建不算第三方', kkPrivate.thirdParty === false && kkPrivate.enabled === true)
const kkPublic = officePreviewState({ ...base, officeEngine: 'kkfileview', kkFileViewUrl: 'https://kk.example.com' })
ok('公网地址判为第三方', kkPublic.thirdParty === true && kkPublic.needsConsent === true)
const kkEmpty = officePreviewState({ ...base, officeEngine: 'kkfileview', kkFileViewUrl: '' })
ok('未填地址时不算第三方（交给接口报错）', kkEmpty.thirdParty === false)

/* ---------- 3. 微软在线预览 ---------- */
console.log('\n[3] 微软在线预览')
const ms = officePreviewState({ ...base, officeEngine: 'microsoft' })
ok('恒为第三方', ms.thirdParty === true && ms.enabled === false)
const msAgreed = officePreviewState({ ...base, officeEngine: 'microsoft', onlyOfficeAllowPublic: true })
ok('同意后可用', msAgreed.enabled === true)

/* ---------- 4. 引擎回退与总开关 ---------- */
console.log('\n[4] 回退与总开关')
ok('未知引擎回退 ONLYOFFICE', officePreviewState({ ...base, officeEngine: 'foo' }).engine === 'onlyoffice')
ok('总开关关闭时一律不可用', officePreviewState({ ...base, onlyOfficeEnabled: false }).enabled === false)
ok('总开关关闭时不提示同意', officePreviewState({ ...base, officeEngine: 'microsoft', onlyOfficeEnabled: false }).needsConsent === false)

/* ---------- 5. 预览地址构造 ---------- */
console.log('\n[5] 预览地址')
const fileUrl = 'https://pan.example.com/dl/eyJhbGciOi.abc-def_ghi'
const kkUrl = kkFileViewPreviewUrl('http://kk.example.com:8012/', fileUrl)
const b64 = Buffer.from(fileUrl, 'utf8').toString('base64')
ok('kk 地址前缀正确', kkUrl.startsWith('http://kk.example.com:8012/onlinePreview?url='), kkUrl.slice(0, 60) + '…')
ok('kk 参数是 base64 再 URL 编码', kkUrl.endsWith(encodeURIComponent(b64)))
ok('kk 参数不含裸 + / =（会被 query 吃掉）', !/[+=]/.test(kkUrl.split('?url=')[1]))
ok('kk 去掉重复斜杠', !kkUrl.includes('8012//onlinePreview'))

const msUrl = microsoftPreviewUrl(fileUrl)
ok('微软地址前缀正确', msUrl.startsWith('https://view.officeapps.live.com/op/view.aspx?src='))
ok('微软参数是 URL 编码的原始地址', msUrl.endsWith(encodeURIComponent(fileUrl)))

/* ---------- 6. 配置项注册 ---------- */
console.log('\n[6] 配置项注册')
for (const key of ['preview.officeEngine', 'preview.kkFileViewUrl']) {
  ok(`${key} 在 schema 中`, CONFIG_ITEM_MAP.has(key))
  ok(`${key} 允许网页保存`, EDITABLE_KEYS.has(key))
}
const engineItem = CONFIG_ITEM_MAP.get('preview.officeEngine')
ok('引擎是枚举且有 3 个选项', engineItem?.type === 'enum' && engineItem.options?.length === 3,
  (engineItem?.options || []).map(o => o[0]).join(','))
ok('默认引擎为 ONLYOFFICE', engineItem?.default === 'onlyoffice')
const urlItem = CONFIG_ITEM_MAP.get('preview.onlyOfficeUrl')
ok('ONLYOFFICE 地址按引擎条件显示', urlItem?.showWhen?.key === 'preview.officeEngine' && urlItem.showWhen.in.includes('onlyoffice'))
const kkItem = CONFIG_ITEM_MAP.get('preview.kkFileViewUrl')
ok('kkFileView 地址按引擎条件显示', kkItem?.showWhen?.in.includes('kkfileview'))

/* ---------- 7. CSP 放行范围 ---------- */
console.log('\n[7] CSP')
function cspOf(preview) {
  const mw = securityHeaders(() => ({ preview }))
  const res = { headers: {}, setHeader(k, v) { this.headers[k] = v } }
  mw({}, res, () => {})
  return res.headers['Content-Security-Policy']
}
function directive(csp, name) {
  return (csp.split(';').map(s => s.trim()).find(s => s.startsWith(name + ' ')) || '')
}

const cspOo = cspOf({ ...base, onlyOfficeUrl: 'https://office.example.com' })
ok('ONLYOFFICE：script-src 放行其 origin', directive(cspOo, 'script-src').includes('https://office.example.com'))
ok('ONLYOFFICE：frame-src 放行其 origin', directive(cspOo, 'frame-src').includes('https://office.example.com'))

const cspKk = cspOf({ ...base, officeEngine: 'kkfileview', kkFileViewUrl: 'http://kk.example.com:8012', onlyOfficeAllowPublic: true })
ok('kkFileView：frame-src 放行其 origin', directive(cspKk, 'frame-src').includes('http://kk.example.com:8012'))
ok('kkFileView：不向 script-src 放行（不需要注入脚本）', !directive(cspKk, 'script-src').includes('kk.example.com'))

const cspMs = cspOf({ ...base, officeEngine: 'microsoft', onlyOfficeAllowPublic: true })
ok('微软：frame-src 放行 view.officeapps.live.com', directive(cspMs, 'frame-src').includes('https://view.officeapps.live.com'))
ok('微软：frame-src 放行子域通配', directive(cspMs, 'frame-src').includes('https://*.officeapps.live.com'))
ok('微软：不向 script-src 放行', !directive(cspMs, 'script-src').includes('officeapps'))

const cspOff = cspOf({ ...base, onlyOfficeEnabled: false, officeEngine: 'microsoft' })
ok('总开关关闭时 frame-src 不放行任何外部来源', directive(cspOff, 'frame-src').trim() === "frame-src 'self' blob:")

const cspBad = cspOf({ ...base, onlyOfficeUrl: 'not-a-url' })
ok('非法地址不影响响应头生成', directive(cspBad, 'frame-src').trim() === "frame-src 'self' blob:")

/* ---------- 8. buildConfig 按引擎分流 ---------- */
console.log('\n[8] buildConfig 分流')
const { OfficeService } = await import('../server/features/office/office.service.js')

function makeService(preview) {
  const service = new OfficeService({
    repo: { stat: async () => ({ size: 1024, mtime: new Date('2026-11-18T00:00:00Z') }) },
    auth: { assertFolderAccess: () => {} }
  })
  service._cfg = () => ({ preview, auth: { shareSecret: 'test-share-secret' } })
  return service
}
const req = {
  headers: { host: 'pan.example.com' }, protocol: 'https',
  get: name => (name === 'host' ? 'pan.example.com' : '')
}
const jwtTtl = url => {
  const token = String(url).split('/dl/')[1]?.split(/[?&]/)[0] || ''
  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'))
    return payload.exp - payload.iat
  } catch { return -1 }
}
const embeddedUrl = url => {
  try {
    const raw = url.split('?url=')[1]
    return Buffer.from(decodeURIComponent(raw), 'base64').toString('utf8')
  } catch { return '' }
}

const svcMs = makeService({ ...base, officeEngine: 'microsoft', onlyOfficeAllowPublic: true })
const cfgMs = await svcMs.buildConfig('/a.docx', req)
ok('微软：engine 正确', cfgMs.engine === 'microsoft')
ok('微软：previewUrl 指向 view.officeapps.live.com', cfgMs.previewUrl.startsWith('https://view.officeapps.live.com/op/view.aspx?src='))
const msTarget = decodeURIComponent(cfgMs.previewUrl.split('src=')[1])
ok('微软：src 解码后是本站直链', msTarget.includes('https://pan.example.com/dl/'))
ok('微软：直链有效期 15 分钟', jwtTtl(msTarget) === 900, String(jwtTtl(msTarget)))

const svcKk = makeService({ ...base, officeEngine: 'kkfileview', kkFileViewUrl: 'http://kk.internal:8012', onlyOfficeAllowPublic: true })
const cfgKk = await svcKk.buildConfig('/a.docx', req)
ok('kk：engine 正确', cfgKk.engine === 'kkfileview')
ok('kk：previewUrl 指向 onlinePreview', cfgKk.previewUrl.startsWith('http://kk.internal:8012/onlinePreview?url='))
ok('kk：内嵌地址解码后是本站直链', embeddedUrl(cfgKk.previewUrl).includes('https://pan.example.com/dl/'))
ok('kk：直链有效期 15 分钟', jwtTtl(embeddedUrl(cfgKk.previewUrl)) === 900, String(jwtTtl(embeddedUrl(cfgKk.previewUrl))))

const svcOo = makeService({ ...base, officeEngine: 'onlyoffice' })
const cfgOo = await svcOo.buildConfig('/a.docx', req)
ok('ONLYOFFICE：engine 正确', cfgOo.engine === 'onlyoffice')
ok('ONLYOFFICE：返回 apiUrl 与编辑器配置', !!cfgOo.apiUrl && !!cfgOo.config?.document?.url)
ok('ONLYOFFICE：直链有效期仍是 5 分钟', jwtTtl(cfgOo.config.document.url) === 300, String(jwtTtl(cfgOo.config.document.url)))

const svcNoKk = makeService({ ...base, officeEngine: 'kkfileview', kkFileViewUrl: '', onlyOfficeAllowPublic: true })
let kkErr = null
try { await svcNoKk.buildConfig('/a.docx', req) } catch (e) { kkErr = e }
ok('kk 未填地址时给出明确报错', /尚未配置 kkFileView 服务地址/.test(kkErr?.message || ''), kkErr?.message || '(未抛错)')

console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
process.exit(fail ? 1 : 0)
