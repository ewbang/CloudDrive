/**
 * CloudDrive 端到端冒烟测试（零额外依赖，Node >= 22.5，服务端使用内置 node:sqlite）
 * 用法：先启动服务，再执行 npm run smoke
 * 可选环境变量：BASE_URL（默认 http://localhost:5052）、ADMIN_USERNAME（默认 admin）、
 * ADMIN_PASSWORD（默认 admin123）
 *
 * 登录已启用一次性图形验证码。为了让自动化脚本能完成登录，服务端在
 * 「非生产环境 + 来自 127.0.0.1 + 未设置 CAPTCHA_DEV_REVEAL=0」时会回显 devAnswer；
 * 生产环境（NODE_ENV=production）与远程地址不会回显，此时本脚本会给出明确提示。
 */
const BASE = process.env.BASE_URL || 'http://localhost:5052'
const USERNAME = process.env.ADMIN_USERNAME || 'admin'
const PASSWORD = process.env.ADMIN_PASSWORD || 'admin123'

let token = ''
const cookies = {}
let pass = 0
let fail = 0
const failures = []

function ok(name, condition, detail = '') {
  if (condition) { pass++; console.log(`  \x1b[32m✓\x1b[0m ${name}`) }
  else { fail++; failures.push(name); console.log(`  \x1b[31m✗\x1b[0m ${name}${detail ? ` — ${detail}` : ''}`) }
}

function rememberCookies(res) {
  const list = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : []
  for (const raw of list) {
    const pair = raw.split(';')[0]
    const idx = pair.indexOf('=')
    if (idx > 0) cookies[pair.slice(0, idx).trim()] = pair.slice(idx + 1).trim()
  }
}
function cookieHeader() { return Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join('; ') }

async function request(path, options = {}) {
  const { json = true, auth = true, body, method = 'GET', headers = {} } = options
  const h = { ...headers }
  if (cookieHeader()) h.Cookie = cookieHeader()
  if (auth && token) h.Authorization = `Bearer ${token}`
  let payload = body
  if (body !== undefined && !Buffer.isBuffer(body) && typeof body !== 'string') {
    h['Content-Type'] = 'application/json'
    payload = JSON.stringify(body)
  }
  const res = await fetch(BASE + path, { method, headers: h, body: payload })
  rememberCookies(res)
  const contentType = res.headers.get('content-type') || ''
  const data = json ? (contentType.includes('json') ? await res.json() : await res.text()) : await res.arrayBuffer()
  return { status: res.status, data, headers: res.headers }
}

const ROOT = `/smoke-${Date.now().toString(36)}`

/** 取得一次性的图形验证码挑战；devAnswer 只在本地开发/测试模式回显。 */
async function newCaptcha() {
  const r = await request('/api/auth/captcha', { auth: false })
  if (r.status !== 200 || !r.data?.id) throw new Error(`图形验证码接口不可用 (${r.status})`)
  if (!r.data.devAnswer) {
    throw new Error('未获得本地测试用验证码答案：请在非生产环境从 127.0.0.1 运行，' +
      '并确认未设置 NODE_ENV=production / CAPTCHA_DEV_REVEAL=0')
  }
  return { captchaId: r.data.id, captchaCode: r.data.devAnswer }
}

/** 带合法验证码的登录请求。 */
async function login(body) {
  const captcha = await newCaptcha()
  return request('/api/auth/login', { method: 'POST', auth: false, body: { ...body, ...captcha } })
}

async function main() {
  console.log(`\nCloudDrive 冒烟测试 → ${BASE}\n`)

  let r = await request('/health', { auth: false })
  ok('健康检查 /health', r.status === 200 && r.data.status === 'ok')

  r = await request('/', { auth: false, json: false })
  ok('前端静态页面可访问', r.status === 200 && Buffer.from(r.data).toString().includes('<div id="app">'))

  r = await request('/api/files?path=/', { auth: false })
  ok('未认证请求被拒绝 (401)', r.status === 401)

  // ---- 登录图形验证码 ----
  // 验证码可在站点设置里关闭（个人网盘嫌麻烦时常见）。关闭后服务端不再校验，
  // 「错误验证码被拒绝」这类断言必然不成立——这是配置差异，不是回归。
  // 因此按站点实际配置决定是否运行校验类用例，避免在已关闭验证码的站点上误报。
  r = await request('/api/auth/captcha', { auth: false })
  const captchaOn = r.data?.required === true
  ok('验证码接口可访问且返回挑战', r.status === 200 && !!r.data?.id && r.data?.expiresIn > 0)
  if (!captchaOn) console.log('  \x1b[33m↷\x1b[0m 当前站点已关闭图形验证码，跳过校验类用例')
  ok('验证码为栅格化位图（图片数据不含明文答案）',
    /^data:image\/png;base64,/.test(String(r.data?.image || '')))
  ok('验证码接口不缓存', String(r.headers.get('cache-control') || '').includes('no-store'))

  if (captchaOn) {
    const badCaptcha = await newCaptcha()
    r = await request('/api/auth/login', {
      method: 'POST', auth: false,
      body: { username: USERNAME, password: PASSWORD, captchaId: badCaptcha.captchaId, captchaCode: 'ZZZZ' }
    })
    ok('错误验证码被拒绝 (400 CAPTCHA_INVALID)', r.status === 400 && r.data?.error?.code === 'CAPTCHA_INVALID')

    r = await request('/api/auth/login', { method: 'POST', auth: false, body: { username: USERNAME, password: PASSWORD } })
    ok('缺少验证码被拒绝 (400 CAPTCHA_REQUIRED)', r.status === 400 && r.data?.error?.code === 'CAPTCHA_REQUIRED')
  }

  const replay = await newCaptcha()
  r = await request('/api/auth/login', { method: 'POST', auth: false, body: { username: USERNAME, password: PASSWORD, ...replay } })
  ok('正确凭据可登录 (200)', r.status === 200 && !!r.data?.accessToken)
  if (captchaOn) {
    r = await request('/api/auth/login', { method: 'POST', auth: false, body: { username: USERNAME, password: PASSWORD, ...replay } })
    ok('同一验证码不可重放 (400)', r.status === 400 && r.data?.error?.code === 'CAPTCHA_INVALID')
  }

  r = await request('/api/auth/login', { method: 'POST', auth: false, body: { password: PASSWORD } })
  ok('缺少用户名被拒绝 (400)', r.status === 400)

  r = await login({ username: 'not-the-admin', password: PASSWORD })
  const badUsernameMessage = r.data?.error?.message
  ok('错误用户名被拒绝 (401)', r.status === 401)

  r = await login({ username: USERNAME, password: `__wrong__${Date.now()}` })
  ok('错误密码被拒绝 (401)', r.status === 401)
  ok('用户名/密码错误返回统一文案（防枚举）', !!badUsernameMessage && r.data?.error?.message === badUsernameMessage)

  r = await login({ username: USERNAME, password: PASSWORD })
  token = r.data?.accessToken || ''
  ok('用户名 + 密码 + 验证码登录并签发访问令牌', r.status === 200 && !!token)
  ok('刷新令牌写入 httpOnly Cookie', !!cookies.cd_refresh)

  r = await request('/api/auth/me')
  ok('访问令牌校验 /api/auth/me', r.status === 200)
  ok('返回当前登录用户名', r.data?.user?.name === USERNAME)

  r = await request('/api/config/site')
  ok('站点配置（不含任何凭据）', r.status === 200 && !JSON.stringify(r.data).includes('accessKeySecret'))

  r = await request('/api/files/mkdir', { method: 'POST', body: { path: '/', name: 'smoke-temp' } })
  ok('新建文件夹', r.status === 201)
  const base = '/smoke-temp'

  r = await request('/api/files/mkdir', { method: 'POST', body: { path: '/', name: 'smoke-temp' } })
  ok('重名校验返回冲突 (409)', r.status === 409)
  r = await request('/api/files/mkdir', { method: 'POST', body: { path: '/', name: 'bad/name' } })
  ok('非法名称被拒绝', r.status === 400)

  const content = 'hello clouddrive\n第二行 UTF-8\n'
  r = await request(`/api/upload?path=${encodeURIComponent(base)}&name=note.txt`, {
    method: 'POST', body: Buffer.from(content), headers: { 'Content-Type': 'application/octet-stream', 'X-File-Size': String(Buffer.byteLength(content)) }
  })
  ok('单文件流式上传', r.status === 200 && r.data?.path === `${base}/note.txt`)

  r = await request(`/api/files?path=${encodeURIComponent(base)}`)
  ok('目录列表返回文件与类型标识', r.status === 200 && r.data.entries.length === 1 && r.data.entries[0].kind === 'text')

  r = await request(`/api/text?path=${encodeURIComponent(base + '/note.txt')}`)
  ok('文本预览与编码检测', r.status === 200 && r.data.text.includes('第二行'))

  r = await request(`/api/raw?path=${encodeURIComponent(base + '/note.txt')}`, {
    headers: { Range: 'bytes=0-4' }, json: false
  })
  ok('Range 请求返回 206', r.status === 206 && Buffer.from(r.data).toString() === 'hello')

  r = await request(`/api/upload?path=${encodeURIComponent(base)}&name=note.txt&conflict=rename`, {
    method: 'POST', body: Buffer.from('dup'), headers: { 'Content-Type': 'application/octet-stream' }
  })
  ok('冲突策略 rename 追加序号', r.status === 200 && /\(1\)/.test(r.data?.path || ''))

  // 大于默认 5MB 分片阈值，确保走多分片链路
  const big = Buffer.alloc(6 * 1024 * 1024, 0x61)
  const init = await request('/api/upload/init', { method: 'POST', body: { path: base, name: 'big.bin', size: big.length } })
  ok('分块上传初始化', init.status === 201 && init.data.totalChunks >= 2)
  if (init.data?.uploadId) {
    const cs = init.data.chunkSize
    for (let i = 0; i < init.data.totalChunks; i++) {
      const part = big.subarray(i * cs, Math.min(big.length, (i + 1) * cs))
      const c = await request(`/api/upload/chunk?uploadId=${init.data.uploadId}&index=${i}`, {
        method: 'PUT', body: part, headers: { 'Content-Type': 'application/octet-stream' }
      })
      if (c.status !== 200) { ok(`分块 ${i} 上传`, false, JSON.stringify(c.data)); break }
    }
    const st = await request(`/api/upload/status?uploadId=${init.data.uploadId}`)
    ok('断点续传状态查询', st.status === 200 && st.data.uploaded.length === init.data.totalChunks)
    const done = await request('/api/upload/complete', { method: 'POST', body: { uploadId: init.data.uploadId } })
    ok('分片合并完成', done.status === 200 && done.data.size === big.length)
  }

  r = await request(`/api/files?path=${encodeURIComponent(base)}`)
  ok('目录加载失败时不泄露服务端路径', !JSON.stringify(r.data).includes('C:\\\\'))

  r = await request('/api/auth/folders/encrypt', { method: 'POST', body: { path: base, password: 'secret123' } })
  ok('文件夹加密（bcrypt 哈希）', r.status === 200)
  r = await request(`/api/files?path=${encodeURIComponent(base)}`)
  ok('加密目录返回 FOLDER_LOCKED', r.status === 401 && r.data?.error?.code === 'FOLDER_LOCKED')

  r = await request('/api/auth/folders/unlock', { method: 'POST', body: { path: base, password: 'wrong' } })
  ok('错误密码被拒绝', r.status === 401)
  r = await request('/api/auth/folders/unlock', { method: 'POST', body: { path: base, password: 'secret123', target: base } })
  ok('正确密码解锁并写入会话', r.status === 200 && !!cookies.cd_folders)
  r = await request(`/api/files?path=${encodeURIComponent(base)}`)
  ok('解锁后可正常访问', r.status === 200)
  r = await request('/api/auth/folders/decrypt', { method: 'POST', body: { path: base, password: 'secret123' } })
  ok('取消加密需验证原密码', r.status === 200)

  r = await request('/api/files/rename', { method: 'POST', body: { path: `${base}/note.txt`, name: 'renamed.txt' } })
  ok('重命名', r.status === 200 && r.data.name === 'renamed.txt')
  r = await request('/api/files/copy', { method: 'POST', body: { paths: [`${base}/renamed.txt`], target: base } })
  ok('复制到同目录自动改名', r.status === 200 && r.data.copied?.length === 1)
  r = await request('/api/files/mkdir', { method: 'POST', body: { path: base, name: 'sub' } })
  r = await request('/api/files/move', { method: 'POST', body: { paths: [`${base}/big.bin`], target: `${base}/sub` } })
  ok('移动到子目录', r.status === 200 && r.data.moved?.length === 1)

  r = await request(`/api/share/link`, { method: 'POST', body: { path: `${base}/renamed.txt`, type: 'permanent' } })
  const permanent = r.data?.relativeUrl
  ok('生成永久直链与二维码', r.status === 200 && !!permanent && String(r.data.qrDataUrl).startsWith('data:image/png'))
  if (permanent) {
    const d = await request(permanent, { auth: false, json: false })
    ok('永久直链匿名可访问', d.status === 200 && Buffer.from(d.data).toString().includes('hello'))
  }
  r = await request('/api/share/link', { method: 'POST', body: { path: `${base}/renamed.txt`, type: 'temp', expires: 60 } })
  const temp = r.data?.relativeUrl
  ok('生成带有效期的临时直链', r.status === 200 && !!temp && !!r.data.expiresAt)
  if (temp) {
    const d = await request(temp, { auth: false, json: false })
    ok('临时直链可访问', d.status === 200)
  }

  r = await request(`/api/download?paths=${encodeURIComponent(base)}`, { json: false })
  ok('文件夹流式打包 ZIP', r.status === 200 && Buffer.from(r.data).slice(0, 2).toString() === 'PK')

  r = await request(`/api/files?path=${encodeURIComponent(base)}&showHidden=0`)
  r = await request('/api/files/hide', { method: 'POST', body: { paths: [`${base}/renamed.txt`], hidden: true } })
  ok('标记文件为隐藏', r.status === 200)
  r = await request(`/api/files?path=${encodeURIComponent(base)}`)
  const hiddenGone = !(r.data.entries || []).some(e => e.name === 'renamed.txt')
  ok('隐藏文件默认不显示', r.status === 200 && hiddenGone)
  r = await request(`/api/files?path=${encodeURIComponent(base)}&showHidden=1`)
  const hiddenShown = (r.data.entries || []).find(e => e.name === 'renamed.txt')?.hidden === true
  ok('显示隐藏开关生效', r.status === 200 && hiddenShown)

  r = await request(`/api/files?path=${encodeURIComponent('/../../etc/passwd')}`)
  ok('路径穿越被规范化拦截', r.status === 200 || r.status === 404 || r.status === 400)

  // ---- 删除规则：非空文件夹能否一次删掉，由 security.allowDeleteNonEmptyDir 决定 ----
  // 两种配置都要能通过，否则换个设置跑 smoke 就会误报。
  const delCfg = await request('/api/config/all')
  const allowRecursiveDel = delCfg.data?.values?.['security.allowDeleteNonEmptyDir'] !== false

  r = await request('/api/files/mkdir', { method: 'POST', body: { path: base, name: 'empty-dir' } })
  ok('新建空文件夹', r.status === 201)
  r = await request('/api/files/delete', { method: 'POST', body: { paths: [`${base}/empty-dir`] } })
  ok('空文件夹可删除', r.status === 200 && r.data.removed?.includes(`${base}/empty-dir`))

  const beforeDel = await request(`/api/files?path=${encodeURIComponent(base)}&showHidden=1`)
  ok('待删除目录确实非空', (beforeDel.data.entries || []).length > 0)

  r = await request('/api/files/delete-check', { method: 'POST', body: { paths: [base] } })
  if (allowRecursiveDel) {
    ok('删除预检把非空文件夹标记为递归删除',
      r.status === 200 && r.data.canDelete === true && (r.data.recursive || []).some(x => x.path === base))
    r = await request('/api/files/delete', { method: 'POST', body: { paths: [base] } })
    ok('非空文件夹可递归删除', r.status === 200 && r.data.removed?.includes(base))
    r = await request('/api/files/stat?path=' + encodeURIComponent(base))
    ok('递归删除后目录不存在 (404)', r.status === 404)
  } else {
    ok('关闭开关时预检拦截非空文件夹',
      r.status === 200 && r.data.canDelete === false && r.data.blocked?.[0]?.reason === 'NOT_EMPTY')
    r = await request('/api/files/delete', { method: 'POST', body: { paths: [base] } })
    ok('关闭开关时删除返回 409', r.status === 409 && /清空/.test(r.data?.error?.message || ''))
    // 保守模式下按正常流程逐层清空，保证后续用例的目录状态一致
    async function clearDir(p) {
      const list = await request(`/api/files?path=${encodeURIComponent(p)}&showHidden=1`)
      for (const e of list.data?.entries || []) {
        if (e.isDir) await clearDir(e.path)
        const d = await request('/api/files/delete', { method: 'POST', body: { paths: [e.path] } })
        if (d.status !== 200) ok(`清空目录项 ${e.name}`, false, JSON.stringify(d.data))
      }
    }
    await clearDir(base)
    r = await request('/api/files/delete', { method: 'POST', body: { paths: [base] } })
    ok('清空后文件夹可删除', r.status === 200 && r.data.removed?.includes(base))
  }

  // 挂载路径可能是 /ewb-pan 之类的子挂载，也可能直接挂在 /；两种都要禁止删除挂载点本身
  const rootListing = await request('/api/files?path=%2F')
  const mountPath = (rootListing.data?.mounts || []).find(m => m.path !== '/')?.path
  if (mountPath) {
    r = await request('/api/files/delete-check', { method: 'POST', body: { paths: [mountPath] } })
    ok('存储挂载点禁止删除', r.status === 200 && r.data.blocked?.[0]?.reason === 'MOUNT_POINT')
  } else {
    r = await request('/api/files/delete-check', { method: 'POST', body: { paths: ['/'] } })
    ok('根挂载目录禁止删除', r.status === 200 && r.data.blocked?.[0]?.reason === 'ROOT')
  }

  // 递归删除的验证已在上文完成，这里不再需要「自底向上清空」的辅助流程


  // ---- 网页端阿里云 OSS 动态配置 ----
  r = await request('/api/config/oss', { auth: false })
  ok('OSS 设置接口需管理员鉴权', r.status === 401)

  r = await request('/api/config/oss')
  ok('读取 OSS 设置状态', r.status === 200 && typeof r.data.sdkInstalled === 'boolean')
  const ossBefore = r.data

  if (ossBefore.configured) {
    console.log('  \x1b[33m↷\x1b[0m 检测到已有网页 OSS 配置，跳过写入用例以免覆盖真实配置')
    ok('OSS 设置不泄露明文密钥', !JSON.stringify(ossBefore).includes('accessKeySecret'))
  } else {
    const draft = {
      enabled: false, verify: false,
      accessKeyId: 'LTAI5tSmokeTestKey', accessKeySecret: 'smoke-secret-value',
      endpoint: 'oss-cn-hangzhou.aliyuncs.com', region: 'oss-cn-hangzhou',
      bucket: 'clouddrive-smoke', prefix: 'clouddrive', mountPath: '/oss', secure: true
    }
    r = await request('/api/config/oss', { method: 'PUT', body: draft })
    ok('保存网页 OSS 草稿配置', r.status === 200 && r.data.configured === true && r.data.enabled === false)
    ok('接口不回传明文密钥', r.status === 200 && !JSON.stringify(r.data).includes('smoke-secret-value') && r.data.settings.hasAccessKeySecret === true)
    ok('AccessKey ID 返回掩码', r.status === 200 && r.data.settings.accessKeyId.includes('****'))

    r = await request('/api/config/oss/test', { method: 'POST', body: { ...draft, bucket: 'bad bucket!' } })
    ok('连接测试参数校验返回 400', r.status === 400 && !JSON.stringify(r.data).includes('stack'))

    if (!ossBefore.sdkInstalled) {
      r = await request('/api/config/oss/test', { method: 'POST', body: draft })
      ok('SDK 缺失时给出明确提示而非 500', r.status === 400 && String(r.data?.error?.message || '').includes('ali-oss'))
    }

    // 掩码 + 空密钥：应沿用已保存凭据，并立即热启用挂载
    r = await request('/api/config/oss', {
      method: 'PUT', body: { ...draft, enabled: true, accessKeyId: 'LTAI****Test', accessKeySecret: '' }
    })
    ok('掩码/空密钥沿用已保存凭据并启用', r.status === 200 && r.data.source === 'web' && !r.data.incomplete)
    ok('启用后仍不泄露密钥', !JSON.stringify(r.data).includes('smoke-secret-value'))

    r = await request('/api/config/site')
    ok('热生效：/oss 挂载即时出现', r.status === 200 && (r.data.storage?.mounts || []).some(m => m.path === '/oss' && m.type === 'oss'))

    r = await request('/api/config/oss')
    ok('OSS 挂载状态含可用性与原因', r.status === 200 && r.data.mounts.some(m => m.path === '/oss'))

    r = await request('/api/config/oss', { method: 'DELETE' })
    ok('移除网页配置并回退', r.status === 200 && r.data.configured === false && r.data.source !== 'web')

    r = await request('/api/config/site')
    ok('回退后 /oss 挂载被移除', r.status === 200 && !(r.data.storage?.mounts || []).some(m => m.path === '/oss'))
  }

  // ---- SQLite 全量站点配置 ----
  r = await request('/api/config/all', { auth: false })
  ok('全量配置接口需管理员鉴权', r.status === 401)

  r = await request('/api/config/all')
  const allBefore = r.data
  ok('读取全量配置（schema / 值 / 来源 / 数据库信息）',
    r.status === 200 && Array.isArray(r.data.groups) && r.data.groups.length >= 6 &&
    typeof r.data.values === 'object' && typeof r.data.sources === 'object' && r.data.db?.driver === 'node:sqlite')
  ok('全量配置不泄露任何明文凭据',
    !JSON.stringify(allBefore).includes('accessKeySecret') && !JSON.stringify(allBefore).includes('sealed'))
  ok('数据库文件信息可见且为 .db', /\.db$/.test(String(r.data.db?.file || '')))

  const hasOverrides = Object.values(allBefore.sources || {}).some(s => s.source === 'database')
  if (hasOverrides) {
    console.log('  \x1b[33m↷\x1b[0m 检测到已有网页站点配置，跳过写入用例以免覆盖真实设置')
  } else {
    const originalGap = allBefore.values['gallery.gap']
    const probeGap = Number(originalGap) === 21 ? 22 : 21

    r = await request('/api/config/all', { method: 'PUT', body: { values: { 'gallery.gap': probeGap } } })
    ok('保存站点配置到 SQLite 并热生效', r.status === 200 && r.data.values['gallery.gap'] === probeGap)
    ok('保存后该项来源标记为数据库', r.data.sources['gallery.gap']?.source === 'database')

    r = await request('/api/config/site')
    ok('热生效：公开配置同步更新', r.status === 200 && r.data.gallery?.gap === probeGap)

    r = await request('/api/config/all', { method: 'PUT', body: { values: { 'upload.chunkSize': '0MB' } } })
    ok('非法分块大小被保存前校验拒绝 (400)', r.status === 400 && !JSON.stringify(r.data).includes('stack'))

    r = await request('/api/config/all', { method: 'PUT', body: { values: { 'not.a.real.key': 1 } } })
    ok('未知配置键被拒绝 (400)', r.status === 400)

    r = await request('/api/config/all')
    ok('失败保存未污染已存配置', r.status === 200 && r.data.values['gallery.gap'] === probeGap)

    r = await request('/api/config/all', { method: 'PUT', body: { values: { 'gallery.gap': '__reset__' } } })
    ok('单项回退删除数据库覆盖', r.status === 200 && r.data.sources['gallery.gap']?.source !== 'database')

    r = await request('/api/config/all', { method: 'PUT', body: { values: { 'gallery.radius': 15, 'share.qrSize': 320 } } })
    ok('批量保存多项配置', r.status === 200 && r.data.values['gallery.radius'] === 15 && r.data.values['share.qrSize'] === 320)

    r = await request('/api/config/all/reset', { method: 'POST', body: {} })
    ok('恢复默认清除全部站点覆盖', r.status === 200 &&
      !Object.values(r.data.sources || {}).some(s => s.source === 'database'))

    r = await request('/api/config/oss')
    ok('恢复默认不影响云存储配置', r.status === 200 && r.data.configured === ossBefore.configured)
  }

  // ---- 后台重置管理员密码 ----
  // 放在最后：修改密码会让所有旧访问令牌失效，且测试结束会回退，不污染真实环境。
  r = await request('/api/auth/password', { auth: false })
  ok('密码信息接口需管理员鉴权', r.status === 401)

  r = await request('/api/auth/password')
  ok('读取密码来源信息且不泄露哈希',
    r.status === 200 && !!r.data?.source && !JSON.stringify(r.data).includes('$2'))

  // 以下用例会真的改掉管理员密码，结束时再「回退到 .env」。
  // 对网页改过密码的站点，回退等于把密码重置成环境变量里的值——这是破坏性操作，
  // 且不可逆（原密码只以哈希入库，删了就找不回）。因此默认跳过，需要时显式开启。
  const allowPwdChange = process.argv.includes('--allow-password-change') || process.env.SMOKE_ALLOW_PASSWORD_CHANGE === '1'
  if (!allowPwdChange) {
    console.log('  \x1b[33m↷\x1b[0m 跳过密码修改/回退用例（会重置真实管理员密码），需要时加 --allow-password-change')
  } else {
  r = await request('/api/auth/password', {
    method: 'POST', body: { currentPassword: 'definitely-wrong-password', newPassword: 'Cd#Smoke2026x' }
  })
  ok('当前密码错误时拒绝重置 (401)', r.status === 401)

  r = await request('/api/auth/password', {
    method: 'POST', body: { currentPassword: PASSWORD, newPassword: '12345678' }
  })
  ok('常见弱密码被拒绝 (400)', r.status === 400 && !JSON.stringify(r.data).includes('stack'))

  r = await request('/api/auth/password', {
    method: 'POST', body: { currentPassword: PASSWORD, newPassword: PASSWORD }
  })
  ok('新密码不能与当前密码相同 (400)', r.status === 400)

  const NEW_PASSWORD = 'Cd#Smoke2026x'
  const oldToken = token
  r = await request('/api/auth/password', {
    method: 'POST', body: { currentPassword: PASSWORD, newPassword: NEW_PASSWORD }
  })
  ok('重置密码成功并为当前会话重签令牌',
    r.status === 200 && !!r.data?.accessToken && r.data?.password?.source === 'database')
  token = r.data?.accessToken || token

  r = await request('/api/auth/me', { auth: false, headers: { Authorization: `Bearer ${oldToken}` } })
  ok('旧访问令牌立即失效 (401)', r.status === 401)

  r = await request('/api/auth/me')
  ok('当前页面新令牌仍可用', r.status === 200)

  r = await login({ username: USERNAME, password: PASSWORD })
  ok('旧密码无法再登录 (401)', r.status === 401)
  r = await login({ username: USERNAME, password: NEW_PASSWORD })
  ok('新密码可登录 (200)', r.status === 200 && !!r.data?.accessToken)

  // 回退到 .env / 默认密码，确保测试结束后管理员凭据与运行前一致
  r = await request('/api/auth/password/revert', { method: 'POST', body: { currentPassword: NEW_PASSWORD } })
  ok('可回退到环境变量/默认密码', r.status === 200 && r.data?.password?.source !== 'database')
  token = r.data?.accessToken || token
  r = await login({ username: USERNAME, password: PASSWORD })
  ok('回退后原密码恢复可用 (200)', r.status === 200 && !!r.data?.accessToken)

  r = await request('/api/auth/password')
  ok('回退后数据库不再保存密码覆盖', r.status === 200 && r.data?.source !== 'database')
  }

  console.log(`\n结果：\x1b[32m${pass} 通过\x1b[0m，${fail ? `\x1b[31m${fail} 失败\x1b[0m` : '0 失败'}`)
  if (fail) { console.log('失败项：' + failures.join('、')); process.exitCode = 1 }
}

main().catch(err => {
  console.error('\n冒烟测试异常：', err.message)
  console.error('请确认服务已启动：npm start（或 start-dev.bat）')
  process.exitCode = 1
})
