/**
 * 七牛云 KODO / 又拍云 USS 设置服务的共用纯函数。
 *
 * 两个后端都走 REST 而非 SDK，因此「草稿合并凭据」「路径合法性校验」
 * 「错误脱敏」「HTTP 状态码翻译」四件事完全一致，抽出来避免复制。
 * OSS / COS 是 SDK 实现、错误形态不同，仍使用各自原有的处理逻辑。
 */

import { domainError } from '../../config/customDomain.js'
import { CloudHttpError } from '../../storage/providers/httpClient.js'
import { describeUpyunError } from '../../storage/providers/upyunClient.js'
import { describeQiniuError } from '../../storage/providers/qiniuClient.js'

/** 掩码值或空串都表示「沿用已保存的凭据」，避免前端把掩码当成真密钥写回去。 */
export function inheritSecret(field, value, existing) {
  const v = String(value ?? '').trim()
  if (!v || v.includes('****')) return existing?.[field] || ''
  return v
}

/**
 * 根路径（对象前缀）的合法性校验。
 * 归一化已在 normalizeRootPath 里完成，这里只兜底那些「归一化后仍不该出现」的形态：
 * 越界、反斜杠、控制字符、以及被当成挂载点根目录的 `/`。
 */
export function rootPathError(prefix) {
  const p = String(prefix ?? '')
  if (!p) return ''
  if (p.startsWith('/') || p.endsWith('/')) return '根路径不要以 / 开头或结尾（例如 photos/2024）'
  if (/[\\\u0000-\u001f]/.test(p)) return '根路径不能包含反斜杠或控制字符'
  if (p.split('/').some(seg => seg === '' || seg === '.' || seg === '..')) {
    return '根路径不能包含空目录段、. 或 ..'
  }
  if (p.length > 512) return '根路径过长（最多 512 个字符）'
  return ''
}

/** 挂载路径 / 根路径 / 各类域名的通用校验，错误追加到 problems。 */
export function validateCommonShape(s, label, problems, extraDomains = []) {
  const segments = s.mountPath.split('/').slice(1)
  if (s.mountPath !== '/' && segments.some(seg => !seg || seg === '.' || seg === '..' || /[\\:*?"<>|]/.test(seg))) {
    problems.push(`${label} 挂载路径不合法（只能使用 / 开头的目录路径，且不能包含 .. 或特殊字符）`)
  }
  const pErr = rootPathError(s.prefix)
  if (pErr) problems.push(`${label} ${pErr}`)
  for (const [field, hint] of [['domain', '下载域名'], ...extraDomains]) {
    const err = domainError(s[field])
    if (err) problems.push(`${label} ${hint}：${err}`)
  }
}

/** 云端错误回显前抹掉密钥，避免把 SecretKey / 密码拼进用户可见文案。 */
export function redact(message, settings, secretFields) {
  let out = String(message || '').slice(0, 300)
  for (const k of secretFields) {
    const secret = settings?.[k]
    if (secret && secret.length >= 4) out = out.split(secret).join('***')
  }
  return out
}

/** 尽量从云厂商的 JSON 错误体里取出可读信息。 */
function responseMessage(err) {
  const body = String(err?.body || '')
  try {
    const parsed = JSON.parse(body)
    return parsed?.error || parsed?.msg || parsed?.message || parsed?.Message || body
  } catch { return body }
}

/**
 * 把 REST 错误翻译成用户能据此行动的原因。
 * 401/403 在两家服务里都可能来自「密钥错」「签名错」「子账号无权限」，
 * 统一给一条覆盖三种成因的提示，比原样抛出 `401 Unauthorized` 有用得多。
 */
export function friendlyRestError(err, settings, secretFields, { label } = {}) {
  const status = Number(err?.status || 0)
  const raw = responseMessage(err)
  const text = `${raw} ${err?.message || ''}`
  // 两家 REST 后端的错误码都能精确定位成因（又拍云「操作员未勾可写入」、
  // 七牛「上传域名地域不匹配」/「stat 请求方式错误」），优先于按状态码粗分的
  // 通用文案，避免把 40100017 或 400 incorrect region 一律说成「密钥填错了」。
  const specific = label === 'USS' ? describeUpyunError(err)
    : label === 'KODO' ? describeQiniuError(err)
      : null
  let reason
  if (specific) reason = specific
  else if (status === 401 || status === 403 || /bad token|invalid signature|signature|auth/i.test(text)) {
    reason = `${label} 凭据不正确、签名不匹配，或该账号没有被授予此空间的读写权限`
  } else if (status === 404 || status === 612 || status === 631 || /no such bucket|bucket not exist|空间不存在/i.test(text)) {
    reason = `${label} 空间不存在，或访问域名 / 地域与空间不匹配`
  } else if (/ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|timeout|socket hang up/i.test(text)) {
    reason = '网络连接超时 / 域名无法解析，请检查外网访问策略与访问域名'
  } else if (err instanceof CloudHttpError) {
    reason = status ? `${label} 接口返回 ${status}：${raw || '请求被拒绝'}` : (raw || err.message)
  } else reason = err?.message || '未知错误'
  return redact(reason, settings, secretFields)
}
