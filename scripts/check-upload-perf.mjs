/**
 * 上传性能与并发策略回归测试。
 * 目标：
 *  1) 验证向同一目录批量上传的耗时为线性（修复前是 O(n²)，6000 文件约 5 小时）
 *  2) 验证重名冲突策略（rename / skip / overwrite）未被单点探测优化破坏
 *  3) 验证 6000 个任务的排队不会退化
 */
const BASE = process.env.BASE_URL || 'http://127.0.0.1:5052'
const USER = process.env.ADMIN_USERNAME || 'admin'
const PASS = process.env.ADMIN_PASSWORD || 'admin123'
const CONCURRENCY = 3

let token = ''
let pass = 0
let fail = 0

function ok(name, cond, extra = '') {
  if (cond) { pass++; console.log(`  ✓ ${name}${extra ? ' — ' + extra : ''}`) }
  else { fail++; console.log(`  ✗ ${name}${extra ? ' — ' + extra : ''}`) }
}

async function login() {
  // 站点可能开启了图形验证码：先取挑战，回环地址会回显 devAnswer 便于本地回归。
  const payload = { username: USER, password: PASS }
  try {
    const cap = await fetch(`${BASE}/api/auth/captcha`).then(r => r.json())
    if (cap?.required && cap.devAnswer) {
      payload.captchaId = cap.id
      payload.captchaCode = cap.devAnswer
    }
  } catch { /* 取不到挑战就按无验证码提交 */ }
  const res = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  })
  if (!res.ok) throw new Error(`登录失败 ${res.status}: ${(await res.text()).slice(0, 160)}`)
  token = (await res.json()).accessToken
}

async function mkdir(parent, name) {
  const res = await fetch(`${BASE}/api/files/mkdir`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ path: parent, name })
  })
  if (res.status !== 200 && res.status !== 201 && res.status !== 409) {
    throw new Error(`mkdir ${parent}/${name} 失败 ${res.status}: ${await res.text()}`)
  }
}

async function list(path) {
  const res = await fetch(`${BASE}/api/files?path=${encodeURIComponent(path)}`, {
    headers: { Authorization: `Bearer ${token}` }
  })
  if (!res.ok) throw new Error(`list 失败 ${res.status}`)
  return (await res.json()).entries
}

async function remove(paths) {
  const res = await fetch(`${BASE}/api/files/delete`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ paths })
  })
  if (!res.ok) throw new Error(`delete 失败 ${res.status}: ${(await res.text()).slice(0, 160)}`)
  return res.json()
}

async function upload(path, name, body, conflict = 'rename') {
  const qs = new URLSearchParams({ path, name, relative: name })
  if (conflict) qs.set('conflict', conflict)
  const res = await fetch(`${BASE}/api/upload?${qs}`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/octet-stream',
      'X-File-Size': String(Buffer.byteLength(body))
    },
    body
  })
  const text = await res.text()
  return { ok: res.ok, status: res.status, data: text ? JSON.parse(text) : null, raw: text }
}

/** 模拟前端 pump：固定并发数消费队列 */
async function uploadBatch(path, count, prefix, sizeBytes = 1024) {
  const payload = Buffer.alloc(sizeBytes, 0x61)
  let cursor = 0
  let active = 0
  const started = Date.now()
  await new Promise((resolve, reject) => {
    const pump = () => {
      while (active < CONCURRENCY && cursor < count) {
        const idx = cursor++
        active++
        upload(path, `${prefix}${String(idx).padStart(5, '0')}.bin`, payload)
          .then(r => { if (!r.ok) reject(new Error(`上传失败 ${r.status}: ${r.raw.slice(0, 200)}`)) })
          .catch(reject)
          .finally(() => { active--; if (cursor >= count && active === 0) resolve(); else pump() })
      }
    }
    pump()
  })
  return Date.now() - started
}

async function main() {
  await login()
  console.log(`\n=== 上传性能回归（并发 ${CONCURRENCY}，1KB 文件）===`)

  const a = '/_perf_tmp_a'
  const b = '/_perf_tmp_b'
  await mkdir('/', '_perf_tmp_a').catch(() => {})
  await mkdir('/', '_perf_tmp_b').catch(() => {})

  // 小样本与大样本对比：线性应接近 3x，平方会接近 9x
  const t200 = await uploadBatch(a, 200, 'a')
  console.log(`  200 个文件: ${(t200 / 1000).toFixed(2)}s （均 ${(t200 / 200).toFixed(1)}ms/个）`)
  const t600 = await uploadBatch(b, 600, 'b')
  console.log(`  600 个文件: ${(t600 / 1000).toFixed(2)}s （均 ${(t600 / 600).toFixed(1)}ms/个）`)

  const ratio = t600 / t200
  console.log(`  耗时比 600/200 = ${ratio.toFixed(2)}x （线性≈3.0，平方≈9.0）`)
  ok('批量上传耗时接近线性', ratio < 5.5, `实测 ${ratio.toFixed(2)}x`)
  ok('单文件均摊开销合理', (t600 / 600) < 60, `${(t600 / 600).toFixed(1)}ms/个`)

  // 目录条目数校验
  const entriesA = await list(a)
  const entriesB = await list(b)
  ok('200 个文件全部落盘', entriesA.length === 200, `实际 ${entriesA.length}`)
  ok('600 个文件全部落盘', entriesB.length === 600, `实际 ${entriesB.length}`)

  // 冲突策略：单点探测优化后必须仍正确
  console.log('\n=== 重名冲突策略回归 ===')
  const body = Buffer.from('hello-clouddrive')
  const first = await upload(a, 'dup.txt', body, 'rename')
  ok('首次上传 dup.txt 成功', first.ok, `status=${first.status}`)
  ok('首次上传保持原名', first.data?.path === `${a}/dup.txt`, `path=${first.data?.path}`)

  const second = await upload(a, 'dup.txt', body, 'rename')
  ok('重名(rename) 上传成功', second.ok, `status=${second.status}`)
  ok('重名(rename) 自动改名', second.data?.path === `${a}/dup (1).txt`, `path=${second.data?.path}`)

  const third = await upload(a, 'dup.txt', body, 'skip')
  ok('重名(skip) 返回 skipped', third.data?.skipped === true, `skipped=${third.data?.skipped}`)

  const overwriteBody = Buffer.from('overwritten-content')
  const fourth = await upload(a, 'dup.txt', overwriteBody, 'overwrite')
  ok('重名(overwrite) 上传成功', fourth.ok, `status=${fourth.status}`)
  const after = (await list(a)).find(e => e.name === 'dup.txt')
  ok('overwrite 覆盖了内容', after?.size === overwriteBody.length, `size=${after?.size}`)

  // 重传同一批文件：此时每个文件都重名，走 rename 去重路径。
  // 若该路径退回「列举整个目录」，重传会重新退化为 O(n²)。
  console.log('\n=== 重传同一批文件（重名 rename 路径）===')
  const tRedo = await uploadBatch(a, 200, 'a')
  console.log(`  重传 200 个同名文件: ${(tRedo / 1000).toFixed(2)}s （均 ${(tRedo / 200).toFixed(1)}ms/个）`)
  ok('重传同名文件均摊开销可控', (tRedo / 200) < (t200 / 200) * 3, `${(tRedo / 200).toFixed(1)}ms/个 vs 首次 ${(t200 / 200).toFixed(1)}ms/个`)
  const renamed = (await list(a)).filter(e => /^a\d{5} \(1\)\.bin$/.test(e.name)).length
  ok('重传文件按规则改名为 (1)', renamed === 200, `实际 ${renamed} 个`)

  // 大量任务排队：默认 1500 档做常规回归；BULK_TARGET=6000 可复现真实的大目录场景
  const bulkTarget = Number(process.env.BULK_TARGET || 1500)
  console.log(`\n=== 队列规模验证（${bulkTarget} 个文件，验证无退化）===`)
  await mkdir('/', '_perf_tmp_c').catch(() => {})
  const tBulk = await uploadBatch('/_perf_tmp_c', bulkTarget, 'c')
  console.log(`  ${bulkTarget} 个文件: ${(tBulk / 1000).toFixed(2)}s （均 ${(tBulk / bulkTarget).toFixed(1)}ms/个）`)
  const perFileBulk = tBulk / bulkTarget
  ok(`${bulkTarget} 文件均摊开销未随规模上升`, perFileBulk < (t600 / 600) * 1.6, `${perFileBulk.toFixed(1)}ms/个 vs 600 时 ${(t600 / 600).toFixed(1)}ms/个`)

  // 回归：写入中转文件（xxx.<12位hex>.part）必须被清掉，也不能在列表里露出来。
  // 曾经因为「删临时文件失败」被当成上传失败（第 50 个之后的文件全部报 500，
  // 而文件其实已落盘），这条断言守住「成品目录里只有成品」。
  const leftover = (await list('/_perf_tmp_c')).filter(e => /\.part$/i.test(e.name)).length
  ok('批量上传后无 .part 临时文件残留', leftover === 0, `实际 ${leftover} 个`)

  // 清场：本脚本会在数据根目录留下三个测试目录，跑完必须删掉，避免污染用户网盘。
  // 注意删除接口不允许直接删非空目录，要先清空子项（这是一次批量删除请求）。
  for (const dir of ['/_perf_tmp_a', '/_perf_tmp_b', '/_perf_tmp_c']) {
    try {
      const children = await list(dir)
      if (children.length) await remove(children.map(e => `${dir}/${e.name}`))
      await remove([dir])
    } catch { /* 目录可能没被创建 */ }
  }

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
  process.exit(fail ? 1 : 0)
}

main().catch(err => { console.error('测试异常:', err.message); process.exit(2) })
