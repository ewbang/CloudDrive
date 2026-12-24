/**
 * 仓储层：只负责数据访问（委托存储适配层）与元数据读写，不含业务规则、不接触 req/res。
 */
export class FilesRepository {
  constructor(ctx) {
    this.ctx = ctx
  }

  get router() { return this.ctx.router }
  get meta() { return this.ctx.meta }

  invalidate() { this.router.invalidate() }
  list(vpath, options) { return this.router.list(vpath, options) }
  stat(vpath) { return this.router.stat(vpath) }
  read(vpath, options) { return this.router.read(vpath, options) }
  readText(vpath, maxBytes) { return this.router.readText(vpath, maxBytes) }
  write(vpath, stream, options) { return this.router.write(vpath, stream, options) }
  writeBuffer(vpath, buffer, options) { return this.router.writeBuffer(vpath, buffer, options) }
  mkdir(vpath) { return this.router.mkdir(vpath) }
  mkdirp(vpath) { return this.router.mkdirp(vpath) }
  remove(vpath) { return this.router.remove(vpath) }
  rename(src, dst) { return this.router.rename(src, dst) }
  copy(src, dst) { return this.router.copy(src, dst) }
  walk(vpath) { return this.router.walk(vpath) }
  presignedUrl(vpath, options) { return this.router.presignedUrl(vpath, options) }
  /** 宿主机真实路径（仅本地磁盘后端有值），属性面板用来提示"去磁盘哪里找"。 */
  realPathOf(vpath) { return this.router.realPathOf(vpath) }
  presignUpload(vpath, options) { return this.router.presignUpload(vpath, options) }
  completeUpload(vpath, ticket, parts) { return this.router.completeUpload(vpath, ticket, parts) }
  abortUpload(vpath, ticket) { return this.router.abortUpload(vpath, ticket) }
  cdnTarget(vpath) { return this.router.cdnTarget(vpath) }
  quota() { return this.router.quota() }
  mountList() { return this.router.mountList() }
}
