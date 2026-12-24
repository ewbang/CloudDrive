/**
 * Office 预览隐私默认项回归。
 *
 * 覆盖：默认关闭；公共文档服务必须显式同意；同意后签名直链只有 5 分钟；
 * 配置写入与站点公开状态使用同一套判定，不能出现「按钮可见但接口拒绝」。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { officePreviewState, OfficeService } from '../server/features/office/office.service.js'
import { CONFIG_ITEM_MAP } from '../server/config/schema.js'

let pass = 0, fail = 0
const ok = (name, cond, extra = '') => {
  if (cond) { pass++; console.log(`  ✓ ${name}${extra ? ' — ' + extra : ''}`) }
  else { fail++; console.log(`  ✗ ${name}${extra ? ' — ' + extra : ''}`) }
}

console.log('\n[1] 默认关闭与显式同意')
const defaults = fs.readFileSync('server/config/index.js', 'utf8')
ok('内置默认关闭 Office 预览', /onlyOfficeEnabled: false/.test(defaults))
ok('内置默认未同意公共文档服务', /onlyOfficeAllowPublic: false/.test(defaults))
ok('config.yaml 默认关闭', /only_office_enabled: false/.test(fs.readFileSync('config.yaml', 'utf8')))
ok('schema 暴露同意开关', CONFIG_ITEM_MAP.has('preview.onlyOfficeAllowPublic'))
ok('schema 默认关闭', CONFIG_ITEM_MAP.get('preview.onlyOfficeEnabled').default === false)

const publicPreview = (enabled = true, allow = false, url = 'https://office.ewbang.com') => ({
  onlyOfficeEnabled: enabled, onlyOfficeUrl: url, onlyOfficeAllowPublic: allow
})
ok('公共服务 + 开启 + 未同意 = 不启用', !officePreviewState(publicPreview()).enabled)
ok('公共服务 + 开启 + 已同意 = 启用', officePreviewState(publicPreview(true, true)).enabled)
ok('公共服务默认关闭时不会提示同意', !officePreviewState(publicPreview(false)).needsConsent)
ok('自建服务无需同意', officePreviewState(publicPreview(true, false, 'https://docs.example.com')).enabled)
ok('公共子域名同样需要同意', officePreviewState(publicPreview(true, false, 'https://cn.office.ewbang.com')).needsConsent)

console.log('\n[2] 编辑器接口 refuses 未确认的第三方')
{
  const service = new OfficeService({ repo: {}, auth: {} })
  service._cfg = () => ({ preview: publicPreview(), auth: { shareSecret: 's' } })
  let err = null
  try { await service.buildConfig('/a.docx', { headers: {} }) } catch (e) { err = e }
  ok('未同意时 buildConfig 拒绝', err?.code === 'BAD_REQUEST' && /第三方/.test(err.message))
  ok('拒绝信息给出可执行选项', /自建|勾选/.test(err?.message || ''))
}
{
  const service = new OfficeService({
    repo: { stat: async () => ({ name: 'a.docx', size: 10, mtime: new Date(), isDir: false }) },
    auth: { assertFolderAccess: () => {} }
  })
  service._cfg = () => ({ preview: publicPreview(true, true), auth: { shareSecret: 'secret' } })
  const cfg = await service.buildConfig('/a.docx', { headers: {}, get: () => 'localhost:5052' })
  const token = cfg.config.document.url.split('/dl/')[1]
  const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'))
  ok('同意后生成的匿名链接只有 5 分钟', payload.exp - payload.iat === 300, String(payload.exp - payload.iat))
  ok('链接不暴露过期以外的额外声明', payload.type === 'temp' && payload.path === '/a.docx')
}

console.log('\n[3] 公开站点状态与保存校验')
{
  const site = fs.readFileSync('server/features/site/site.service.js', 'utf8')
  ok('站点公开状态复用同一判定', /officePreviewState\(c\.preview\)\.enabled/.test(site))
  const settings = fs.readFileSync('server/features/site/settings.service.js', 'utf8')
  ok('保存配置时校验第三方同意', /needsConsent/.test(settings) && /officeTouched/.test(settings))
  const ui = fs.readFileSync('web/src/components/SettingsDialog.vue', 'utf8')
  ok('设置界面给出同意复选框', /preview\.onlyOfficeAllowPublic/.test(ui) && /我确认可以把文件内容交给该文档服务/.test(ui))
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
if (fail) process.exitCode = 1
