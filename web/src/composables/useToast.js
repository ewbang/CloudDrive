import { reactive } from 'vue'

export const toasts = reactive([])
let seq = 0

function push(message, type = 'info', timeout = 3600) {
  const id = ++seq
  toasts.push({ id, message, type })
  if (timeout > 0) setTimeout(() => dismiss(id), timeout)
  return id
}

export function dismiss(id) {
  const i = toasts.findIndex(t => t.id === id)
  if (i >= 0) toasts.splice(i, 1)
}

export const toast = {
  info: (m, t) => push(m, 'info', t),
  success: (m, t) => push(m, 'success', t),
  warn: (m, t) => push(m, 'warn', t),
  error: (m, t) => push(m, 'error', t || 5200),
  dismiss
}

/**
 * 通用兜底文案：只在「服务端没有给出具体原因」时使用。
 * 这些 code 的 message 本身要么是浏览器侧拼的（NETWORK_ERROR / HTTP_ERROR），
 * 要么是刻意脱敏的（INTERNAL_ERROR），直接展示对用户没有信息量。
 */
const GENERIC_TEXT = {
  NETWORK_ERROR: '无法连接服务，请检查网络或后端是否已启动',
  INTERNAL_ERROR: '服务器内部错误，请稍后重试或查看服务日志',
  HTTP_ERROR: '服务端返回了错误响应',
  UPLOAD_FAILED: '上传失败',
  UPLOAD_INTERRUPTED: '上传中断，文件未完整送达服务端',
  UNKNOWN: '操作失败，请稍后重试'
}

/** 这些码属于「浏览器/网络层」的通用错误，不能拿 message 覆盖兜底文案 */
const TRANSPORT_CODES = new Set(['NETWORK_ERROR', 'INTERNAL_ERROR', 'HTTP_ERROR', 'UPLOAD_FAILED', 'UPLOAD_INTERRUPTED', 'UNKNOWN'])

/**
 * 把任意异常拆成「给人看的原因」+「排查用的细节」。
 *
 * 为什么需要拆开：上传失败时用户真正想知道的是「为什么这一个文件传不上去」，
 * 而「失败」两个字没有任何信息量。服务端的业务错误（如「分片不完整：已上传
 * 3/10」「单文件不能超过 10 GB」）本身就带具体原因，必须原样透出；只有网络层
 * 与服务端 500 这类没有业务语义的错误，才退回到通用文案。
 *
 * @param {Error & {code?:string,status?:number,details?:object}} err
 * @param {{progress?:number}} ctx  progress=失败时的完成度，用来区分「没连上」和「传到一半断了」
 * @returns {{code:string,status:number,errno:string,reason:string,detail:string}}
 */
export function describeError(err, ctx = {}) {
  const code = err?.code || 'UNKNOWN'
  const status = Number(err?.status) || 0
  const raw = String(err?.message || '').trim()
  const errno = err?.details?.errno ? String(err.details.errno) : ''
  const progress = Number(ctx.progress) || 0

  let reason
  if (code === 'NETWORK_ERROR') {
    // 已经传了一部分说明连接是被中途掐断的（服务重启、代理超时、网卡切换），
    // 一字节都没传出去更像是压根连不上（后端没启动、端口不通）。排查方向不同。
    reason = progress > 0
      ? '传输中断：连接在上传途中被关闭，可重试'
      : GENERIC_TEXT.NETWORK_ERROR
  } else if (code === 'UPLOAD_INTERRUPTED') {
    reason = GENERIC_TEXT.UPLOAD_INTERRUPTED
  } else if (!TRANSPORT_CODES.has(code) && raw) {
    // 服务端/底层给出的是具体业务原因，原样展示（这正是用户要的「具体原因」）
    reason = raw
  } else if (status && code !== 'INTERNAL_ERROR') {
    // 传输层错误但拿到了 HTTP 状态码：至少把状态码告诉用户，便于判断是 4xx 参数问题还是 5xx 服务问题
    // （INTERNAL_ERROR 本身就是 500 语义，再拼一遍状态码属于噪音）
    reason = `${GENERIC_TEXT[code] || '请求失败'}（HTTP ${status}）`
  } else {
    reason = GENERIC_TEXT[code] || raw || '操作失败，请稍后重试'
  }

  // 细节行：code · HTTP 状态 · 系统 errno · 与原因不同的原始 message
  const detail = [
    code,
    status ? `HTTP ${status}` : '',
    errno,
    raw && raw !== reason ? raw : ''
  ].filter(Boolean).join(' · ')

  return { code, status, errno, reason, detail }
}

/** 只需要一行文案时的便捷入口（toast / 表单提示等）。 */
export function friendlyError(err) {
  if (!err) return '未知错误'
  return describeError(err).reason
}
