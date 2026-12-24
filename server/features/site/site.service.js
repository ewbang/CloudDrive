import { getConfig, getRevision, onConfigChange } from '../../config/index.js'
import { officePreviewState } from '../office/office.service.js'

// 仅推送公开配置，凭据和密码哈希不下发。
export class SiteService {
  constructor(ctx) {
    this.ctx = ctx
    this.clients = new Set()
    this.unsubscribe = onConfigChange(() => this.broadcast())
  }

  publicConfig() {
    const c = getConfig()
    return {
      siteName: 'CloudDrive',
      revision: getRevision(),
      upload: {
        maxConcurrent: Number(c.upload.maxConcurrent) || 3,
        maxFileSize: c.upload.maxFileSizeBytes,
        chunkSize: c.upload.chunkSizeBytes,
        conflictStrategy: c.upload.conflictStrategy
      },
      gallery: {
        columns: c.gallery.columns,
        gap: Number(c.gallery.gap) || 12,
        thumbnailSize: Number(c.gallery.thumbnailSize) || 200,
        radius: Number(c.gallery.radius) || 8,
        showFilename: !!c.gallery.showFilename,
        fit: c.gallery.fit
      },
      preview: {
        textMaxSize: c.preview.textMaxSizeBytes,
        // 只下发公开开关与地址；JWT 密钥永远不出后端，这里仅给布尔状态。
        // enabled 与编辑器接口共用同一判定：未确认第三方数据外发时一律视为关闭。
        onlyOffice: {
          enabled: officePreviewState(c.preview).enabled,
          needsConsent: officePreviewState(c.preview).needsConsent,
          url: String(c.preview.onlyOfficeUrl || ''),
          publicUrl: String(c.preview.onlyOfficePublicUrl || ''),
          jwtEnabled: !!c.preview.onlyOfficeJwtSecret
        }
      },
      security: {
        hiddenPatterns: (c.security.hiddenPatterns || []).map(String),
        allowDirectLinkHidden: !!c.security.allowDirectLinkHidden,
        allowDirectLinkEncrypted: !!c.security.allowDirectLinkEncrypted,
        // 前端据此判断「直链」页签给出的地址能否被未登录的人打开，避免复制出一个必然 403 的链接
        requireAuthDirectLink: !!c.security.requireAuthDirectLink
      },
      share: { tempLinkTtl: c.share.tempLinkTtlSeconds, qrSize: Number(c.share.qrSize) || 256 },
      storage: { mounts: this.ctx.router.mountList() }
    }
  }

  subscribe(req, res) {
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8')
    res.setHeader('Cache-Control', 'no-cache, no-transform')
    res.setHeader('Connection', 'keep-alive')
    res.setHeader('X-Accel-Buffering', 'no')
    res.flushHeaders?.()
    const client = { res }
    const send = (event, data) => {
      try { res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`) } catch { /* closed */ }
    }
    send('config', this.publicConfig())
    client.heartbeat = setInterval(() => { try { res.write(': ping\n\n') } catch { /* closed */ } }, 25_000)
    this.clients.add(client)
    req.on('close', () => { clearInterval(client.heartbeat); this.clients.delete(client) })
    return client
  }

  broadcast() {
    const data = this.publicConfig()
    for (const client of this.clients) {
      try { client.res.write(`event: config\ndata: ${JSON.stringify(data)}\n\n`) } catch { this.clients.delete(client) }
    }
  }

  dispose() {
    for (const c of this.clients) {
      clearInterval(c.heartbeat)
      try { c.res.end() } catch { /* noop */ }
    }
    this.clients.clear()
    this.unsubscribe?.()
  }
}
