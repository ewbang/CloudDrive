/**
 * 类型化错误体系：客户端只会看到规范化的 { error: { code, message, details } }。
 * 服务层/仓储层只抛 AppError，绝不把底层堆栈或文件系统细节交给前端。
 */
export class AppError extends Error {
  constructor(code, message, status = 400, details = null, options = {}) {
    super(message)
    this.name = this.constructor.name
    this.code = code
    this.status = status
    this.details = details
    this.expose = options.expose !== false
    this.cause = options.cause || null
  }
  toJSON() {
    return { code: this.code, message: this.message, ...(this.details ? { details: this.details } : {}) }
  }
}

export class BadRequestError extends AppError {
  constructor(message = '请求参数不合法', details) { super('BAD_REQUEST', message, 400, details) }
}
export class UnauthorizedError extends AppError {
  constructor(message = '登录已失效，请重新登录', details) { super('UNAUTHORIZED', message, 401, details) }
}
export class FolderLockedError extends AppError {
  constructor(path, message = '该目录已加密，请输入密码') {
    super('FOLDER_LOCKED', message, 401, { path, requiresPassword: true })
  }
}
export class ForbiddenError extends AppError {
  constructor(message = '没有权限执行此操作', details) { super('FORBIDDEN', message, 403, details) }
}
export class NotFoundError extends AppError {
  constructor(message = '文件或目录不存在', details) { super('NOT_FOUND', message, 404, details) }
}
export class ConflictError extends AppError {
  constructor(message = '目标位置已存在同名文件', details) { super('CONFLICT', message, 409, details) }
}
/**
 * 多页面并发保存设置时的版本冲突（409）。
 * 复用 ConflictError 的 409 语义，只把 code 换成前端约定的 SETTINGS_CONFLICT；
 * 附带服务端当前 revision，由 errorHandler 映射到响应体顶层供前端刷新。
 */
export class SettingsConflictError extends ConflictError {
  constructor(revision) {
    super('设置已在其它页面被修改，请重新加载后再保存')
    this.code = 'SETTINGS_CONFLICT'
    this.revision = revision
  }
}
export class InvalidNameError extends AppError {
  constructor(message = '名称包含非法字符', details) { super('INVALID_NAME', message, 400, details) }
}
export class PayloadTooLargeError extends AppError {
  constructor(message = '文件超过允许的大小上限', details) { super('PAYLOAD_TOO_LARGE', message, 413, details) }
}
export class StorageUnavailableError extends AppError {
  constructor(message = '存储后端当前不可用', details) { super('STORAGE_UNAVAILABLE', message, 503, details) }
}
export class TooManyRequestsError extends AppError {
  constructor(message = '请求过于频繁，请稍后再试') { super('RATE_LIMITED', message, 429) }
}
/** 图形校验失败：前端据此自动刷新验证码并显示验证码输入区。 */
export class CaptchaError extends AppError {
  constructor(code = 'CAPTCHA_INVALID', message = '验证码不正确') { super(code, message, 400) }
}

/**
 * 把底层 fs / SDK 异常翻译为稳定的业务错误，避免泄露内部路径。
 *
 * 为什么要把 errno 逐个映射成中文：上传失败时前端要展示「具体原因」，
 * 如果全都落到 INTERNAL_ERROR，用户只能看到「服务器内部错误」——
 * 磁盘满、权限不足、句柄耗尽、文件被占用这些情况其实都能给出可执行的提示。
 * 注意：只翻译 errno，绝不把 err.path / err.message 透给客户端（含绝对路径）。
 */
export function normalizeError(err) {
  if (err instanceof AppError) return err
  const code = err?.code
  if (code === 'ENOENT') return new NotFoundError('文件或目录不存在')
  if (code === 'EEXIST') return new ConflictError('目标位置已存在同名文件')
  if (code === 'EACCES' || code === 'EPERM') return new ForbiddenError('文件系统权限不足，请检查运行用户对数据目录的读写权限')
  if (code === 'ENOSPC') return new StorageUnavailableError('磁盘空间不足，无法写入')
  if (code === 'ENOTDIR') return new NotFoundError('路径不是有效目录')
  if (code === 'EISDIR') return new BadRequestError('目标路径是一个目录，无法写入文件')
  if (code === 'ENOTEMPTY') return new ConflictError('目录非空，无法删除或覆盖')
  if (code === 'EBUSY') return new AppError('FILE_BUSY', '文件正被其他程序占用，请稍后重试', 409)
  if (code === 'EMFILE' || code === 'ENFILE') return new StorageUnavailableError('服务端同时打开的文件过多，请稍后重试')
  if (code === 'EIO') return new StorageUnavailableError('存储介质读写错误（EIO），请检查磁盘健康状态')
  if (code === 'EFBIG') return new PayloadTooLargeError('文件超出文件系统允许的单文件大小')
  if (code === 'ENOTFOUND' || code === 'ECONNREFUSED' || code === 'EHOSTUNREACH') {
    return new StorageUnavailableError(`无法连接存储服务（${code}），请检查网络或云存储配置`)
  }
  if (code === 'ETIMEDOUT' || code === 'ESOCKETTIMEDOUT') return new StorageUnavailableError('存储服务响应超时，请稍后重试')
  // 客户端中断上传（关页面 / 断网 / 主动取消）：连接提前关闭，数据没写完
  if (code === 'ERR_STREAM_PREMATURE_CLOSE' || code === 'ECONNRESET' || code === 'ERR_STREAM_DESTROYED') {
    return new AppError('UPLOAD_INTERRUPTED', '上传连接中断，文件未完整接收，请重试', 400)
  }
  if (code === 'LIMIT_FILE_SIZE') return new PayloadTooLargeError()
  // 兜底 500：把 errno 放进 details 供前端展示排查线索（只是错误码，不含路径）
  return new AppError('INTERNAL_ERROR', '服务器内部错误，请稍后重试或查看服务日志', 500,
    code ? { errno: String(code) } : null, { cause: err })
}
