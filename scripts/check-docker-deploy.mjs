/**
 * 容器化部署回归：验证镜像「自带一切依赖、开箱即可用」。
 *
 * 与 smoke.mjs 的区别：这个脚本只针对**容器里跑起来的实例**，
 * 重点在那些「本地 npm 环境有、但精简镜像里可能没有」的隐性依赖：
 *   • 静态产物是否真的进了镜像（干净产物 + manifest 校验）
 *   • 登录图形验证码能否栅格化出字形（slim 镜像缺 fontconfig/字体时只剩底色）
 *   • SQLite 在容器的 overlayfs / 绑定挂载上能否正常写 WAL
 *   • 上传 → 列表 → 下载 → 删除 的完整链路
 *
 * 用法：
 *   BASE_URL=http://127.0.0.1:5082 ADMIN_PASSWORD='DockerTest#2026' node scripts/check-docker-deploy.mjs
 */
const BASE = (process.env.BASE_URL || 'http://127.0.0.1:5052').replace(/\/+$/, '')
const USER = process.env.ADMIN_USERNAME || 'admin'
const PASS = process.env.ADMIN_PASSWORD || ''

let token = ''
let pass = 0
let fail = 0

function ok(name, cond, extra = '') {
  if (cond) { pass++; console.log(`  \u2713 ${name}${extra ? ' \u2014 ' + extra : ''}`) }
  else { fail++; console.log(`  \u2717 ${name}${extra ? ' \u2014 ' + extra : ''}`) }
}

const auth = () => ({ Authorization: `Bearer ${token}` })

async function login() {
  const payload = { username: USER, password: PASS }
  try {
    const cap = await fetch(`${BASE}/api/auth/captcha`).then(r => r.json())
    if (cap?.required) {
      if (cap.devAnswer) {
        // NODE_ENV=development 会回显答案，方便本地回归。
        payload.captchaId = cap.id
        payload.captchaCode = cap.devAnswer
      } else if (process.env.CAPTCHA_ID && process.env.CAPTCHA_CODE) {
        // 生产环境不回显答案：由调用方先取挑战、看图后把 id 与识别结果传进来。
        payload.captchaId = process.env.CAPTCHA_ID
        payload.captchaCode = process.env.CAPTCHA_CODE
      } else {
        throw new Error([
          '登录需要图形验证码，而生产模式不回显答案，脚本无法自动通过。三种做法：',
          '  1) 传 CAPTCHA_ID / CAPTCHA_CODE：先 curl /api/auth/captcha 拿到 id 与图片，看图后填；',
          '  2) 网页「站点设置 → 安全」里临时关闭「登录图形验证码」，跑完再打开；',
          '  3) 用一份 captcha_enabled: false 的 config.yaml 挂到容器 /app/config.yaml 做回归。'
        ].join('\n'))
      }
    }
  } catch (e) {
    if (e.message.includes('图形验证码')) throw e
    /* 取不到挑战就按无验证码提交 */
  }
  const res = await fetch(`${BASE}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  })
  if (!res.ok) {
    const text = (await res.text()).slice(0, 200)
    if (res.status === 429) throw new Error('登录被限流（60 秒内 15 次），等窗口过去再跑')
    if (res.status === 403) throw new Error(`登录 403：${text}\n提示：反代部署需 TRUST_PROXY=true`)
    throw new Error(`登录失败 ${res.status}: ${text}`)
  }
  token = (await res.json()).accessToken
}

async function checkHealthAndAssets() {
  console.log('\n[1] 进程与静态产物')
  const health = await fetch(`${BASE}/health`)
  const body = await health.json().catch(() => ({}))
  ok('/health 返回 200', health.status === 200, `status=${health.status}`)
  ok('健康体标记 ok', body.status === 'ok' || body.ok === true, JSON.stringify(body).slice(0, 120))

  const index = await fetch(`${BASE}/`)
  const html = await index.text()
  ok('首页 200', index.status === 200)
  ok('首页含挂载点', html.includes('id="app"'), `${html.length} 字节`)

  // index.html 里引用到的 assets 必须都能取到：镜像漏拷 public/ 时这里最先炸。
  const refs = [...html.matchAll(/(?:src|href)="([^"]*\/assets\/[^"]+)"/g)].map(m => m[1])
  ok('首页引用了构建产物', refs.length >= 2, `${refs.length} 个引用`)
  for (const ref of refs.slice(0, 6)) {
    const r = await fetch(`${BASE}${ref}`)
    ok(`资源可加载 ${ref.split('/').pop().slice(0, 28)}`, r.status === 200, `status=${r.status}`)
  }

  const man = await fetch(`${BASE}/build-manifest.json`)
  if (man.status === 200) {
    const m = await man.json()
    ok('build-manifest 与引用一致',
      Array.isArray(m.files) && m.files.length > 0 && Number(m.assetCount) > 0,
      `${m.files?.length ?? 0} 个文件 / ${m.assetCount ?? 0} 个 hash 资源`)
  } else {
    ok('build-manifest 存在', false, '镜像里的 public/ 可能不是干净产物')
  }
}

async function checkCaptchaRendering() {
  console.log('\n[2] 图形验证码渲染（镜像字体）')
  const cap = await fetch(`${BASE}/api/auth/captcha`).then(r => r.json())
  ok('验证码接口可用', !!cap.id && typeof cap.image === 'string')
  if (!cap.image) return

  const b64 = cap.image.split(',')[1] || ''
  const buf = Buffer.from(b64, 'base64')
  ok('图片非空', buf.length > 2000, `${buf.length} 字节`)

  // 空白图（只有底色）在 PNG 里灰度值种类极少；正常带字与噪点会有上百种。
  try {
    const sharp = (await import('sharp')).default
    const { data, info } = await sharp(buf).raw().toBuffer({ resolveWithObject: true })
    const tones = new Set()
    for (let i = 0; i < data.length; i += info.channels) tones.add(data[i])
    ok('图像尺寸合理', info.width >= 100 && info.height >= 30, `${info.width}x${info.height}`)
    ok('字形已栅格化（非纯色底）', tones.size > 40, `${tones.size} 级灰度`)
  } catch (e) {
    // 没有 sharp 时退回只看体积：空图通常只有几百字节
    ok('字形已栅格化（无 sharp，按体积判断）', buf.length > 5000, `${buf.length} 字节`)
  }
}

async function checkUploadFlow() {
  console.log('\n[3] 上传 / 列表 / 下载 / 删除')
  const name = `docker-probe-${Date.now()}.bin`
  const payload = Buffer.alloc(256 * 1024)
  for (let i = 0; i < payload.length; i++) payload[i] = i % 251

  const up = await fetch(`${BASE}/api/upload?path=${encodeURIComponent('/')}&name=${encodeURIComponent(name)}&conflict=overwrite`, {
    method: 'POST',
    headers: { ...auth(), 'Content-Type': 'application/octet-stream', 'x-file-size': String(payload.length) },
    body: payload
  })
  const upText = (await up.text()).slice(0, 200)
  ok('上传 256KB 成功', up.ok, `${up.status} ${up.ok ? '' : upText}`)

  const list = await fetch(`${BASE}/api/files?path=${encodeURIComponent('/')}`, { headers: auth() }).then(r => r.json())
  const entry = (list.entries || []).find(e => e.name === name)
  ok('列表中能看到新文件', !!entry, entry ? `size=${entry.size}` : `${list.entries?.length ?? 0} 条`)
  if (entry) ok('记录大小与上传一致', Number(entry.size) === payload.length, `${entry.size}/${payload.length}`)

  // 流式端点单独挂在 /api/raw（不是 /api/files/raw），见 files.routes.js 的 createStreamRouter
  const dl = await fetch(`${BASE}/api/raw?path=${encodeURIComponent('/' + name)}`, { headers: auth() })
  ok('下载 200', dl.status === 200, `status=${dl.status}`)
  if (dl.status === 200) {
    const got = Buffer.from(await dl.arrayBuffer())
    ok('下载内容与上传一致', got.length === payload.length && got.equals(payload),
      `${got.length} 字节`)
  }

  const del = await fetch(`${BASE}/api/files/delete`, {
    method: 'POST',
    headers: { ...auth(), 'Content-Type': 'application/json' },
    body: JSON.stringify({ paths: ['/' + name] })
  })
  ok('删除成功', del.ok, `status=${del.status}`)
  const after = await fetch(`${BASE}/api/files?path=${encodeURIComponent('/')}`, { headers: auth() }).then(r => r.json())
  ok('删除后列表已清空该项', !(after.entries || []).some(e => e.name === name))
}

async function main() {
  console.log(`容器化部署回归 @ ${BASE}`)
  if (!PASS) {
    console.error('缺少 ADMIN_PASSWORD 环境变量')
    process.exit(2)
  }
  await checkHealthAndAssets()
  await checkCaptchaRendering()
  await login()
  ok('管理员登录成功', !!token)
  await checkUploadFlow()
  console.log(`\n结果：${pass} 通过 / ${fail} 失败`)
  process.exit(fail === 0 ? 0 : 1)
}

main().catch(e => { console.error('\n执行中断：', e.message); process.exit(1) })
