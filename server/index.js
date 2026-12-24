import { initConfig, getConfig, startConfigWatcher, onConfigChange, closeDatabase } from './config/index.js'
import { logger } from './core/logger.js'
import { createStorageRouter } from './storage/index.js'
import { MetaService } from './features/meta/meta.service.js'
import { AuthService } from './features/auth/auth.service.js'
import { CaptchaService } from './features/auth/captcha.service.js'
import { LoginLogsService } from './features/auth/loginLogs.service.js'
import { FilesRepository } from './features/files/files.repository.js'
import { TrashService } from './features/files/trash.service.js'
import { FilesService } from './features/files/files.service.js'
import { UploadService } from './features/files/upload.service.js'
import { ShareService } from './features/share/share.service.js'
import { ShareRecordsService } from './features/share/shareRecords.service.js'
import { DownloadLinksService } from './features/share/downloadLinks.service.js'
import { CollectService } from './features/collect/collect.service.js'
import { SiteService } from './features/site/site.service.js'
import { OssSettingsService } from './features/site/ossSettings.service.js'
import { CosSettingsService } from './features/site/cosSettings.service.js'
import { KodoSettingsService } from './features/site/kodoSettings.service.js'
import { UssSettingsService } from './features/site/ussSettings.service.js'
import { SettingsService } from './features/site/settings.service.js'
import { BackupService } from './features/site/backup.service.js'
import { DeploymentService } from './features/site/deployment.service.js'
import { SearchService } from './features/search/search.service.js'
import { OfficeService } from './features/office/office.service.js'
import { createApp } from './app.js'

/**
 * 服务启动入口（bootstrap）。
 * 启动顺序刻意分层，保证「配置就绪 → 存储就绪 → 各业务服务就绪 → HTTP 监听」：
 *   1. initConfig()       集中校验 config.yaml / 环境变量，失败则快速退出（fail-fast）
 *   2. createStorageRouter 建立多存储后端路由（本地 / OSS / COS / KODO / USS 挂载点）
 *   3. 实例化所有业务服务，逐个注入共享上下文 ctx（repo / auth / uploads / share ...）
 *   4. onConfigChange      注册热重载：config.yaml 变化时重建存储适配器
 *   5. createApp(ctx)      构建 Express 应用并监听端口
 *   6. 延迟 6s 预热搜索快照（避免和挂载初始化抢资源）
 *   7. 注册 SIGTERM/SIGINT 优雅停机，并兜底强制退出
 */
async function main() {
  // Phase 2：配置集中校验 + 快速失败，再初始化各层
  const config = initConfig()
  const router = await createStorageRouter(config)

  const ctx = { router }
  ctx.meta = new MetaService()
  ctx.auth = new AuthService({ meta: ctx.meta })
  ctx.captcha = new CaptchaService()
  ctx.loginLogs = new LoginLogsService()
  ctx.repo = new FilesRepository(ctx)
  ctx.trash = new TrashService(ctx)
  setInterval(() => ctx.trash.sweep().catch(err => logger.warn('回收站清理失败', { error: err.message })), 3600000).unref()
  ctx.files = new FilesService(ctx)
  ctx.search = new SearchService(ctx)
  ctx.uploads = new UploadService(ctx)
  // 重启后无法续传旧分片，启动时清理上次进程遗留的临时目录
  await ctx.uploads.cleanOrphans().catch(err => logger.warn('上传残留清理失败', { error: err.message }))
  ctx.share = new ShareService(ctx)
  ctx.shareRecords = new ShareRecordsService(ctx)
  ctx.downloadLinks = new DownloadLinksService(ctx)
  ctx.collects = new CollectService(ctx)
  ctx.ossSettings = new OssSettingsService(ctx)
  ctx.cosSettings = new CosSettingsService(ctx)
  ctx.kodoSettings = new KodoSettingsService(ctx)
  ctx.ussSettings = new UssSettingsService(ctx)
  ctx.settings = new SettingsService(ctx)
  ctx.backup = new BackupService(ctx)
  ctx.office = new OfficeService(ctx)
  ctx.site = new SiteService(ctx)
  ctx.deployment = new DeploymentService(ctx)

  // config.yaml 热重载时重建存储适配器（挂载点可运行时增删）
  onConfigChange(async next => {
    try {
      await router.rebuild(next)
      // 挂载点可能已变化，旧的搜索快照不再可信
      ctx.search?.invalidate()
    } catch (err) { logger.error('存储适配器重建失败', { error: err.message }) }
  })

  const stopWatching = startConfigWatcher()
  const app = createApp(ctx)
  const server = app.listen(config.server.port, () => {
    logger.info('CloudDrive 服务已启动', {
      port: config.server.port,
      url: `http://localhost:${config.server.port}`,
      nodeEnv: config.nodeEnv,
      db: config.db?.file,
      mounts: router.mountList()
    })
  })

  server.on('error', err => {
    logger.error('服务监听失败', { error: err.message })
    process.exitCode = 1
  })

  // 空闲预热搜索快照：冷启动首次搜索本要等一次全量扫描（OSS 上万对象约数秒），
  // 延后到启动稳定后再扫，避免和挂载点初始化、上传清理抢资源。
  const warmupTimer = setTimeout(() => { ctx.search.warmup() }, 6000)
  warmupTimer.unref?.()

  let shuttingDown = false
  function shutdown(signal) {
    if (shuttingDown) return
    shuttingDown = true
    logger.info('收到停机信号，开始优雅停机', { signal })
    stopWatching()
    ctx.site.dispose()
    ctx.auth.dispose()
    ctx.captcha.dispose()
    ctx.loginLogs?.dispose()
    ctx.uploads.dispose()
    server.close(() => {
      closeDatabase()
      logger.info('HTTP 连接已关闭，服务退出')
      process.exit(0)
    })
    // 强制兜底，避免长连接阻塞退出
    setTimeout(() => { logger.warn('优雅停机超时，强制退出'); process.exit(1) }, 10_000).unref()
  }
  process.on('SIGTERM', () => shutdown('SIGTERM'))
  process.on('SIGINT', () => shutdown('SIGINT'))
  process.on('uncaughtException', err => logger.error('未捕获异常', { error: err.message, stack: err.stack }))
  process.on('unhandledRejection', err => logger.error('未处理的 Promise 拒绝', { error: String(err) }))

  return { app, server, ctx }
}

main().catch(err => {
  logger.error('服务启动失败', { error: err.message, stack: err.stack })
  process.exit(1)
})

export { getConfig }
