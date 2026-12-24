const base = 'http://127.0.0.1:5052'

async function j(url, opts = {}) {
  const res = await fetch(base + url, opts)
  const text = await res.text()
  let data
  try { data = JSON.parse(text) } catch { data = text }
  return { status: res.status, data, headers: res.headers }
}

const cap = await j('/api/auth/captcha')
if (!cap.data?.devAnswer) { console.log('no devAnswer', cap); process.exit(1) }
const login = await j('/api/auth/login', {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ username: 'admin', password: 'admin123', captchaId: cap.data.id, captchaCode: cap.data.devAnswer })
})
const token = login.data?.accessToken
if (!token) { console.log('login failed', login); process.exit(1) }
const H = { Authorization: `Bearer ${token}` }

// 先列根目录，拿真实文件名叫测试用
const root = await j('/api/files?path=/', { headers: H })
console.log('根目录条目数:', root.data?.entries?.length)
console.log('前 5 个:', root.data?.entries?.slice(0, 5).map(e => `${e.isDir ? 'D' : 'F'} ${e.name}`))

const sample = root.data?.entries?.find(e => !e.isDir)?.name || 'a'
const folder = root.data?.entries?.find(e => e.isDir)?.name || ''
const key = (folder || sample).slice(0, 2)
console.log('\n--- 用关键词测试:', key)

const t0 = Date.now()
const s1 = await j(`/api/search?q=${encodeURIComponent(key)}&limit=10`, { headers: H })
console.log('第一次(冷):', s1.status, '耗时', Date.now() - t0, 'ms', JSON.stringify({
  total: s1.data?.total, scanned: s1.data?.scanned, cached: s1.data?.cached,
  partial: s1.data?.partial, elapsed: s1.data?.elapsed
}))
console.log('结果:', s1.data?.items?.slice(0, 5).map(i => `${i.isDir ? 'D' : 'F'} ${i.name} @ ${i.parent}`))

const t1 = Date.now()
const s2 = await j(`/api/search?q=${encodeURIComponent(key)}&limit=10`, { headers: H })
console.log('第二次(热):', '耗时', Date.now() - t1, 'ms cached =', s2.data?.cached, 'elapsed =', s2.data?.elapsed)

// 空查询与超长查询
const e1 = await j('/api/search?q=', { headers: H })
console.log('空查询:', e1.status, e1.data?.error?.code)
const e2 = await j('/api/search?q=' + 'x'.repeat(101), { headers: H })
console.log('超长查询:', e2.status, e2.data?.error?.code)

// 大小写与中文
const s3 = await j(`/api/search?q=${encodeURIComponent(key.toUpperCase())}`, { headers: H })
console.log('大写关键词 total:', s3.data?.total, '(应与小写一致:', s1.data?.total, ')')

// 子序列
const s4 = await j(`/api/search?q=${encodeURIComponent('zzzzzz')}`, { headers: H })
console.log('无匹配:', s4.status, 'total =', s4.data?.total, 'items =', s4.data?.items?.length)
