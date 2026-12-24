/**
 * 整库备份与迁移回归（v2）。
 *
 * 覆盖：口令强制、加密外壳、预览与完整性校验、整库恢复、自动恢复点、回滚、
 *       旧版 v1 兼容、路径穿越防护，以及恢复后配置/凭据/挂载是否仍然可用。
 *
 * 注意：脚本会真的对当前实例做一次「导出 → 改造 → 恢复」，结束时把数据恢复原状。
 * 默认跑本机 5052，可用 BASE=http://127.0.0.1:5299 指向隔离实例。
 */
const BASE = process.env.BASE || 'http://127.0.0.1:5052'
const PASSWORD = 'cd-backup-test-2026'
const STAMP = Date.now().toString(36)
const DIR = `/__bak-${STAMP}`

let token = ''
const results = []
const ok = (cond, label, extra = '') => {
  results.push(!!cond)
  console.log(`  ${cond ? '✓' : '✗'} ${label}${extra ? ' · ' + extra : ''}`)
}

async function login() {
  const cap = await (await fetch(BASE + '/api/auth/captcha')).json()
  const r = await fetch(BASE + '/api/auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'admin123', captchaId: cap.id, captchaCode: cap.devAnswer })
  })
  const d = await r.json()
  if (!d.accessToken) throw new Error('登录失败：' + JSON.stringify(d).slice(0, 200))
  token = d.accessToken
}

async function request(path, { method = 'GET', body, auth = true } = {}) {
  const headers = {}
  if (auth && token) headers.Authorization = 'Bearer ' + token
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  const r = await fetch(BASE + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) })
  const type = r.headers.get('content-type') || ''
  const data = type.includes('json') ? await r.json().catch(() => null) : await r.text()
  return { status: r.status, data }
}

const sleep = ms => new Promise(r => setTimeout(r, ms))

console.log('\n[1] 备份出口与校验')
await login()
const o0 = (await request('/api/config/backup')).data
ok(o0?.db?.shares >= 0 && o0?.db?.loginLogs > 0, '概况含业务数据量', `分享 ${o0.db.shares} · 收集 ${o0.db.collects} · 日志 ${o0.db.loginLogs}`)
ok(Array.isArray(o0.fullIncludes) && o0.fullIncludes.includes('管理员密码'), '概况如实列出整库包含项')
ok((o0.notIncluded || []).every(x => !x.includes('分享记录')), '不再把业务数据列为「不包含」')

let r = await request('/api/config/backup/export', { method: 'POST', body: { kind: 'full' } })
ok(r.status === 400, '整库导出未给口令被拒', r.data?.message)

r = await request('/api/config/backup/export', { method: 'POST', body: { kind: 'full', password: '123' } })
ok(r.status === 400, '口令过短被拒', r.data?.message)

r = await request('/api/config/backup/export', { method: 'POST', body: { kind: 'full', password: PASSWORD, includeKey: true } })
ok(r.status === 200, '整库导出成功', r.status !== 200 ? JSON.stringify(r.data).slice(0, 200) : '')
const full = r.data
ok(full.format === 'clouddrive-backup' && full.version === 2 && full.kind === 'full', '外壳为 v2 / full')
ok(!!full.encryption?.data && !full.payload, '整库备份一定是加密的')
ok(!JSON.stringify(full).includes('SQLite format 3'), '文件里不含明文数据库')
ok(full.manifest?.tables?.loginLogs === o0.db.loginLogs, '清单行数与实例一致', JSON.stringify(full.manifest?.tables))
ok(full.includes?.settingsKey === true, '默认带走加密密钥')
console.log('    备份体积：', Math.round(JSON.stringify(full).length / 1024), 'KB')

r = await request('/api/config/backup/export', { method: 'POST', body: { kind: 'full', password: PASSWORD, includeKey: false } })
const noKey = r.data
ok(r.status === 200 && noKey.includes?.settingsKey === false, '可以不带走密钥')

r = await request('/api/config/backup/export', { method: 'POST', body: { kind: 'config', includeCredentials: false } })
ok(r.status === 200 && !r.data.encryption && !!r.data.payload, '仅配置可明文导出')
ok(!JSON.stringify(r.data).includes('secretKey'), '明文配置里没有云存储密钥')
const cfgPayload = r.data.payload

console.log('\n[2] 预览与完整性')
r = await request('/api/config/backup/inspect', { method: 'POST', body: { file: full } })
ok(r.status === 200 && r.data.needsPassword === true, '未给口令时只返回清单')
ok(r.data?.manifest?.tables?.shares === o0.db.shares, '清单可直接看到分享数量')

r = await request('/api/config/backup/inspect', { method: 'POST', body: { file: full, password: 'wrong-password' } })
ok(r.status === 400, '错误口令被拒', r.data?.message)

r = await request('/api/config/backup/inspect', { method: 'POST', body: { file: full, password: PASSWORD } })
ok(r.status === 200 && r.data.integrity === 'ok', '正确口令下校验库完整性', JSON.stringify(r.data?.tables))

r = await request('/api/config/backup/inspect', { method: 'POST', body: { file: { format: 'whatever' } } })
ok(r.status === 400, '非备份文件被拒')

r = await request('/api/config/backup/inspect', { method: 'POST', body: { file: { ...full, version: 99 } } })
ok(r.status === 400, '未知版本被拒', r.data?.message)

console.log('\n[3] 整库恢复')
await request('/api/files/mkdir', { method: 'POST', body: { path: '/', name: DIR.slice(1) } })
const made = await request('/api/collects', {
  method: 'POST',
  body: { name: `__bak-${STAMP}`, description: '备份回归探测', path: DIR, requireCode: false, expireMode: 'days', expireDays: 1 }
})
ok(made.status === 201, '导出后新增一个收集任务（用于验证会被回退）', String(made.data?.id || ''))
const mutated = (await request('/api/config/backup')).data
ok(mutated.db.collects === o0.db.collects + 1, '当前收集任务 +1', `${o0.db.collects} → ${mutated.db.collects}`)

const beforeSnaps = (await request('/api/config/backup/snapshots')).data.items.length
r = await request('/api/config/backup/import', { method: 'POST', body: { file: full, password: PASSWORD } })
ok(r.status === 200, '整库恢复成功', r.status !== 200 ? JSON.stringify(r.data).slice(0, 240) : '')
if (r.status === 200) {
  ok(r.data.restored === 'full', '返回恢复类型 full')
  ok(r.data.counts?.collects === o0.db.collects, '恢复后收集任务回到备份时数量', String(r.data.counts?.collects))
  ok(/登录日志/.test(r.data.warning || '') && !/undefined/.test(r.data.warning || ''), '提示文案含真实条数', (r.data.warning || '').slice(0, 80) + '…')
  ok(/pre-import-/.test(r.data.safety?.name || ''), '自动生成恢复点', r.data.safety?.name || '')
}

const after = (await request('/api/config/backup')).data
ok(after.db.collects === o0.db.collects, '探测任务已被备份覆盖掉', `${after.db.collects}`)
const taskList = JSON.stringify((await request('/api/collects')).data)
ok(!taskList.includes(`__bak-${STAMP}`), '列表里不再出现探测任务')

const cos = (await request('/api/config/cos')).data
const oss = (await request('/api/config/oss')).data
ok(cos?.settings?.credentialsBroken === false, 'COS 凭据在恢复后仍可解')
ok(oss?.settings?.credentialsBroken === false, 'OSS 凭据在恢复后仍可解')
ok(cos?.settings?.bucket === o0.cos?.bucket, '云存储配置未被改坏', cos?.settings?.bucket || '')
const mounts = cos?.mounts || []
ok(mounts.some(m => m.type === 'cos') && mounts.some(m => m.type === 'oss'), '挂载按恢复后的配置重建',
  mounts.map(m => `${m.type}:${m.available ? '在线' : '离线'}`).join(' '))

const site = await request('/api/config/site')
ok(site.status === 200, '恢复后站点配置接口正常')

const snaps = (await request('/api/config/backup/snapshots')).data.items
ok(snaps.length >= beforeSnaps + 1, '恢复点数量增加', `${beforeSnaps} → ${snaps.length}`)

console.log('\n[4] 回滚')
const target = snaps[0]
r = await request('/api/config/backup/rollback', { method: 'POST', body: { name: target.name } })
ok(r.status === 200, '回滚到恢复点成功', r.status !== 200 ? JSON.stringify(r.data).slice(0, 200) : r.data.rolledBackTo)
const rolled = (await request('/api/config/backup')).data
ok(rolled.db.collects === o0.db.collects + 1, '回滚后探测任务又回来了', `${rolled.db.collects}`)

r = await request('/api/config/backup/rollback', { method: 'POST', body: { name: '../../config/clouddrive.db' } })
ok(r.status === 400, '恢复点路径穿越被拒', r.data?.message)
r = await request('/api/config/backup/rollback', { method: 'POST', body: { name: 'pre-import-19990101-000000-zzzz.db' } })
ok(r.status === 400, '不存在的恢复点被拒', r.data?.message)

console.log('\n[5] 旧版兼容')
const v1 = {
  format: 'clouddrive-config-backup', version: 1, app: 'CloudDrive',
  createdAt: new Date().toISOString(), includesCredentials: false,
  // 用当前实例的真实配置构造，导入相当于原样写回，不会破坏数据
  payload: cfgPayload,
  summary: { settingsCount: Object.keys(cfgPayload.settings || {}).length, meta: { folders: 0, hidden: 0 } }
}
r = await request('/api/config/backup/inspect', { method: 'POST', body: { file: v1 } })
ok(r.status === 200 && r.data.legacy === true && r.data.kind === 'config', 'v1 文件被识别为旧版配置')
r = await request('/api/config/backup/import', { method: 'POST', body: { file: v1 } })
ok(r.status === 200 && r.data.restored === 'config', 'v1 文件可导入（仅覆盖配置）', r.data?.warning?.slice(0, 40) || '')

console.log('\n[6] 收尾：把实例恢复到测试前的状态')
r = await request('/api/config/backup/import', { method: 'POST', body: { file: full, password: PASSWORD } })
ok(r.status === 200, '重新导入测试前的整库备份')
await request('/api/files/delete', { method: 'POST', body: { paths: [DIR] } })
const final = (await request('/api/config/backup')).data
ok(final.db.shares === o0.db.shares && final.db.collects === o0.db.collects, '数据量与测试前一致',
  `分享 ${final.db.shares} · 收集 ${final.db.collects}`)
const finalCos = (await request('/api/config/cos')).data
ok(finalCos?.settings?.credentialsBroken === false && finalCos?.settings?.bucket === o0.cos?.bucket, '收尾后云存储配置完好')

await sleep(200)
const passed = results.filter(Boolean).length
console.log(`\n结果：${passed}/${results.length} 项通过${passed === results.length ? '，全部通过' : ''}`)
process.exit(passed === results.length ? 0 : 1)
