/**
 * 存储适配层统一契约。上层 API / 服务层只依赖本接口，不感知本地 FS 或 OSS 差异。
 * 所有路径均为「挂载点内的虚拟相对路径」，以 / 开头，根目录为 /。
 */
export class StorageAdapter {
  constructor(mount, config) {
    this.mount = mount
    this.config = config
    this.available = true
    this.unavailableReason = ''
  }

  get key() { return `${this.mount.type}:${this.mount.path}` }
  get type() { return this.mount.type }

  async init() { return this }

  /* eslint-disable no-unused-vars */
  async list(rel) { throw new Error('StorageAdapter.list 未实现') }
  async stat(rel) { throw new Error('StorageAdapter.stat 未实现') }
  async read(rel, options = {}) { throw new Error('StorageAdapter.read 未实现') }
  async readText(rel, maxBytes = 5 * 1024 * 1024) { throw new Error('StorageAdapter.readText 未实现') }
  async write(rel, stream, options = {}) { throw new Error('StorageAdapter.write 未实现') }
  async mkdir(rel) { throw new Error('StorageAdapter.mkdir 未实现') }
  async remove(rel, options = {}) { throw new Error('StorageAdapter.remove 未实现') }
  async rename(src, dst) { throw new Error('StorageAdapter.rename 未实现') }
  async copy(src, dst) { throw new Error('StorageAdapter.copy 未实现') }
  async *walk(rel) { throw new Error('StorageAdapter.walk 未实现'); yield null }
  /**
   * 全量扫描：yield 每一个文件与每一级目录（含非空目录）。
   * 与 walk() 的差别在于 walk 只产出「空目录」（专供复制时补建目录），
   * 无法用于按名称检索文件夹，因此全局搜索走本方法。
   */
  async *scan(rel) { throw new Error('StorageAdapter.scan 未实现'); yield null }
  async presignedUrl(rel, options = {}) { return null }
  /**
   * 直传票据：浏览器拿票据后直接把文件字节发给对象存储，服务器全程不碰文件体。
   * 本地存储返回 null，由上层回落到中继上传。
   *
   *   {
   *     mode: 'single' | 'multipart',
   *     method: 'PUT' | 'POST',          // 浏览器直接发出的请求方法
   *     url,                             // 对象存储地址（已签名）
   *     headers: {},                     // 必须原样携带的请求头
   *     fields: {},                      // method=POST 时的表单字段（file 由前端追加且必须最后）
   *     uploadId, partSize, parts: [...] // multipart 专用
   *   }
   *
   * 注意：签名里包含的请求头（如 Content-Type）必须与浏览器实际发送的值完全一致。
   */
  async presignUpload(rel, options = {}) { return null }
  /**
   * 该对象在宿主机上的真实路径，供「属性」面板展示，方便用户直接去磁盘上找。
   * 只有本地磁盘后端有意义；对象存储没有"文件路径"这种概念，返回空串。
   */
  realPath(rel) { return '' }
  /** multipart 完成：parts 为 [{ index, etag }]，服务器只传元信息，不传文件字节。 */
  async completeUpload(rel, ticket, parts = []) { throw new Error('StorageAdapter.completeUpload 未实现') }
  /** multipart 中止；单文件直传没有可中止的服务端状态，适配器可留空。 */
  async abortUpload(rel, ticket) { /* 默认无操作 */ }
  /**
   * CDN 直链目标：{url, domain, customDomain, provider, providerName}。
   * 本地存储返回 null —— 本地文件只能经本站下载，不存在 CDN。
   */
  cdnTarget(rel) { return null }
  async quota() { return null }
  /* eslint-enable no-unused-vars */
}

/** 把条目补齐为前端依赖的统一结构 */
export function makeEntry({ name, rel, isDir = false, size = 0, mtime = null, mime = null, virtual = false, hidden = false }) {
  return {
    name,
    path: rel,
    isDir,
    size: Number(size) || 0,
    mtime: mtime ? new Date(mtime).toISOString() : null,
    mime: mime || 'application/octet-stream',
    virtual,
    hidden
  }
}
