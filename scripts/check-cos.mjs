/**
 * 腾讯云 COS 接入验证（无需真实云端凭据）。
 *
 * 用法：先启动服务，再执行 node scripts/check-cos.mjs
 * 覆盖：
 *   1. 未配置时接口形态正确、SDK 已安装、默认挂载路径为 /cos
 *   2. 参数校验：空凭据 / 桶名缺 APPID / 非法挂载路径 均被拒绝
 *   3. 保存后热挂载生效、密钥脱敏、挂载路径 / 自动纠正为 /cos
 *   4. 连接测试对错误凭据给出可行动的原因（不是裸 500）
 *   5. 移除后回退、本地挂载始终可用（云端配置不影响本地）
 *
 * 不校验真实读写：那需要可用的 SecretId / SecretKey 与存储桶，属于部署后的联调步骤。
 */
const BASE = process.env.BASE_URL || 'http://localhost:5052'
const USERNAME = process.env.ADMIN_USERNAME || 'admin'
const PASSWORD = process.env.ADMIN_PASSWORD || 'admin123'

let token = ''
let pass = 0
const failures = []
const ok = (name, cond, detail = '') => {
  if (cond) { pass++; console.log(`  \x1b[32m✓\x1b[0m ${name}`) }
  else { failures.push(name); console.log(`  \x1b[31m✗\x1b[0m ${name}${detail ? ` — ${detail}` : ''}`) }
}

async function request(path, { body, method = 'GET', auth = true } = {}) {
  const h = {}
  if (auth && token) h.Authorization = `Bearer ${token}`
  let payload = body
  if (body !== undefined) { h['Content-Type'] = 'application/json'; payload = JSON.stringify(body) }
  const res = await fetch(BASE + path, { method, headers: h, body: payload })
  const ct = res.headers.get('content-type') || ''
  const data = ct.includes('json') ? await res.json() : await res.text()
  return { status: res.status, data }
}

async function login() {
  const cap = await request('/api/auth/captcha', { auth: false })
  if (!cap.data?.devAnswer) throw new Error('未取到本地验证码答案，请在非生产环境从本机运行')
  const r = await request('/api/auth/login', {
    method: 'POST', auth: false,
    body: { username: USERNAME, password: PASSWORD, captchaId: cap.data.id, captchaCode: cap.data.devAnswer }
  })
  if (r.status !== 200) throw new Error(`登录失败：${r.status} ${JSON.stringify(r.data)}`)
  token = r.data.accessToken
}

const localList = () => request('/api/files?path=/')
const cosMount = d => (d?.mounts || []).find(m => m.type === 'cos')

async function main() {
  await login()

  console.log('\n[1] 初始状态')
  const before = await request('/api/config/cos')
  ok('接口可访问', before.status === 200, `${before.status}`)
  ok('未配置时 source=none', before.data?.source === 'none', before.data?.source)
  ok('识别到 COS SDK', before.data?.sdkInstalled === true, String(before.data?.sdkInstalled))
  ok('默认挂载路径为 /cos', before.data?.settings?.mountPath === '/cos', before.data?.settings?.mountPath)
  ok('密钥字段不落前端', before.data?.settings?.secretKey === undefined)
  const localBefore = await localList()
  ok('本地根目录可读', localBefore.status === 200, `${localBefore.status}`)

  console.log('\n[2] 参数校验')
  const empty = await request('/api/config/cos', { method: 'PUT', body: { enabled: true, verify: false } })
  ok('空凭据被拒绝', empty.status === 400, `${empty.status}`)
  ok('提示缺 SecretId', /SecretId/.test(JSON.stringify(empty.data)), JSON.stringify(empty.data).slice(0, 80))

  const badBucket = await request('/api/config/cos', {
    method: 'PUT',
    body: { enabled: true, verify: false, secretId: 'AKIDtest', secretKey: 'k', bucket: 'no-appid', region: 'ap-guangzhou' }
  })
  ok('桶名缺 APPID 被拒绝', badBucket.status === 400, `${badBucket.status}`)
  ok('提示 APPID 后缀', /APPID/.test(JSON.stringify(badBucket.data)), JSON.stringify(badBucket.data).slice(0, 80))

  const badMount = await request('/api/config/cos', {
    method: 'PUT',
    body: {
      enabled: true, verify: false, secretId: 'AKIDtest', secretKey: 'k',
      bucket: 'cd-check-1250000000', region: 'ap-guangzhou', mountPath: '/bad|path'
    }
  })
  ok('非法挂载路径被拒绝', badMount.status === 400, `${badMount.status}`)

  console.log('\n[3] 保存并热挂载')
  const saved = await request('/api/config/cos', {
    method: 'PUT',
    body: {
      enabled: true, verify: false,
      secretId: 'AKIDcheckcos0000000000000000000000', secretKey: 'check-secret-key',
      bucket: 'cd-check-1250000000', region: 'ap-guangzhou',
      prefix: 'clouddrive', mountPath: '/', secure: true
    }
  })
  ok('保存成功', saved.status === 200, `${saved.status} ${JSON.stringify(saved.data).slice(0, 120)}`)
  ok('来源为数据库', saved.data?.source === 'web', saved.data?.source)
  ok('挂载路径 / 自动纠正为 /cos', saved.data?.settings?.mountPath === '/cos', saved.data?.settings?.mountPath)
  ok('未开启验证时不发起探测', saved.data?.connection === null, JSON.stringify(saved.data?.connection))
  const mount = cosMount(saved.data)
  ok('侧边栏挂载已出现', !!mount, JSON.stringify(saved.data?.mounts))
  ok('挂载名为「腾讯云存储」', mount?.name === '腾讯云存储', mount?.name)
  ok('挂载类型为 cos', mount?.type === 'cos', mount?.type)
  ok('挂载在 /cos 而非根目录', mount?.path === '/cos', mount?.path)

  const view = await request('/api/config/cos')
  ok('SecretId 已脱敏', /^AKID\*{4}/.test(view.data?.settings?.secretId || ''), view.data?.settings?.secretId)
  ok('SecretKey 只回传是否存在', view.data?.settings?.hasSecretKey === true && view.data?.settings?.secretKey === undefined)

  console.log('\n[3b] 与其它挂载点重名时自动让位')
  const collide = await request('/api/config/cos', {
    method: 'PUT',
    body: {
      enabled: true, verify: false,
      secretId: 'AKIDcheckcos0000000000000000000000', secretKey: 'check-secret-key',
      bucket: 'cd-check-1250000000', region: 'ap-guangzhou', mountPath: '/oss', secure: true
    }
  })
  ok('保存成功', collide.status === 200, `${collide.status}`)
  ok('未占用 OSS 的 /oss', !collide.data?.mounts?.some(m => m.type === 'cos' && m.path === '/oss'), JSON.stringify(collide.data?.mounts))
  ok('改挂到 /cos', collide.data?.mounts?.some(m => m.type === 'cos' && m.path === '/cos'), JSON.stringify(collide.data?.mounts))
  ok('返回调整说明', collide.data?.mountAdjusted?.requested === '/oss', JSON.stringify(collide.data?.mountAdjusted))

  console.log('\n[4] 本地存储不受影响')
  const localAfter = await localList()
  ok('本地根目录仍可读', localAfter.status === 200, `${localAfter.status}`)
  ok('本地根目录不混入云端内容', !(localAfter.data?.entries || []).some(e => e.name === '腾讯云存储' || e.name === 'cos'))

  console.log('\n[5] 连接测试的错误可读')
  const tested = await request('/api/config/cos/test', {
    method: 'POST',
    body: {
      secretId: 'AKIDinvalid', secretKey: 'invalid', bucket: 'cd-check-1250000000',
      region: 'xx-invalid-region', prefix: '', mountPath: '/cos'
    }
  })
  ok('测试失败返回 4xx 而非 500', tested.status >= 400 && tested.status < 500, `${tested.status}`)
  ok('错误信息可读（含原因）', /连接测试未通过|网络|存储桶|SecretId/.test(JSON.stringify(tested.data)), JSON.stringify(tested.data).slice(0, 120))

  console.log('\n[6] 移除配置并回退')
  const removed = await request('/api/config/cos', { method: 'DELETE' })
  ok('移除成功', removed.status === 200 && removed.data?.removed === true, `${removed.status}`)
  ok('移除后 source=none', removed.data?.source === 'none', removed.data?.source)
  ok('移除后挂载消失', !cosMount(removed.data), JSON.stringify(removed.data?.mounts))
  const localFinal = await localList()
  ok('本地根目录依然可读', localFinal.status === 200, `${localFinal.status}`)

  console.log(`\n===== 结果：${pass} 通过，${failures.length} 失败 =====`)
  if (failures.length) { console.log('失败项：\n - ' + failures.join('\n - ')); process.exit(1) }
}

main().catch(err => { console.error('\n执行中断：', err.message); process.exit(1) })
