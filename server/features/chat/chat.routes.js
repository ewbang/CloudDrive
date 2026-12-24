import express from 'express'
import { randomBytes, randomUUID } from 'node:crypto'
import path from 'node:path'
import fs from 'node:fs/promises'
import { createWriteStream } from 'node:fs'
import { pipeline } from 'node:stream/promises'
import { Transform } from 'node:stream'
import { getDb, dbFilePath } from '../../config/db.js'
import { getConfig, onConfigChange } from '../../config/index.js'
import { asyncHandler } from '../../core/middleware.js'
import { BadRequestError, ForbiddenError, NotFoundError, TooManyRequestsError, PayloadTooLargeError } from '../../core/errors.js'
import { validateName, normalizeVirtual } from '../../utils/virtualPath.js'
import { contentDisposition } from '../../utils/httpStream.js'
import { logger } from '../../core/logger.js'

const day = 86400000
const MB = 1024 * 1024
const config = () => getConfig().chat
function folder() {
  const dir = path.resolve(path.dirname(dbFilePath()), 'chat_temp')
  for (const mount of getConfig().storage.mounts) {
    if (mount.type !== 'local') continue
    const root = path.resolve(getConfig().abs.projectRoot, mount.root || getConfig().dataRoot)
    const relative = path.relative(root, dir)
    if (!relative || (!path.isAbsolute(relative) && relative.split(path.sep)[0] !== '..')) {
      throw new ForbiddenError('聊天临时目录与网盘目录重叠，请调整本地存储路径')
    }
  }
  return dir
}
const sql = query => getDb().prepare(query)
const guestName = id => '访客 ' + id.slice(0, 6).toUpperCase()
// 旧会话的 name 同时存放初始访客编号和客服备注，客户改名不覆盖备注。
const adminLabel = r => r.name === guestName(r.id) ? r.nickname || r.name : r.name
const roomById = id => sql('SELECT * FROM chat_rooms WHERE id=?').get(id)
const active = room => room && !room.closed && room.expires > Date.now()
const activeOnly = room => {
  if (!active(room)) throw new ForbiddenError('会话已结束或链接已过期')
}
function filePath(key) {
  if (!/^[a-f0-9-]{36}$/.test(key)) throw new NotFoundError('附件不可用')
  return path.join(folder(), key)
}
function imageType(b) {
  if (b.subarray(0, 8).toString('hex') === '89504e470d0a1a0a') return 'image/png'
  if (b.subarray(0, 3).toString('hex') === 'ffd8ff') return 'image/jpeg'
  if (/^GIF8[79]a/.test(b.toString('ascii', 0, 6))) return 'image/gif'
  if (b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') return 'image/webp'
  return null
}
async function removeFiles(rows) {
  for (const row of rows) {
    if (!row.attachment) continue
    await fs.rm(filePath(row.attachment), { force: true })
    sql('UPDATE chat_messages SET attachment=NULL WHERE id=? AND attachment=?').run(row.id, row.attachment)
  }
}
export async function pruneChat() {
  const now = Date.now()
  const cutoff = now - config().days * day
  await removeFiles(sql('SELECT id,attachment FROM chat_messages WHERE attachment IS NOT NULL AND created<=?')
    .all(Math.max(cutoff, now - config().fileDays * day)))
  sql('DELETE FROM chat_messages WHERE created<=? AND attachment IS NULL').run(cutoff)
  sql('DELETE FROM chat_rooms WHERE (closed OR expires<=?) AND created<=? AND NOT EXISTS (SELECT 1 FROM chat_messages WHERE room=chat_rooms.id)').run(now, cutoff)
  // 进程中断留下的临时文件不属于任何聊天记录。
  const names = await fs.readdir(folder()).catch(err => { if (err.code !== 'ENOENT') throw err; return [] })
  for (const key of names) {
    if (!/^[a-f0-9-]{36}$/.test(key)) continue
    const file = filePath(key)
    if ((await fs.stat(file)).mtimeMs < now - day && !sql('SELECT 1 FROM chat_messages WHERE attachment=?').get(key)) {
      await fs.rm(file, { force: true })
    }
  }
}

export function createChatRouter(ctx, requireAuth) {
  const router = express.Router()
  const streams = new Map()
  let reserved = 0
  const online = id => [...streams.values()].includes(id)
  // 只推送变更通知，消息正文和文件依然通过有权限校验的请求获取。
  function notify(id, kind = 'update') {
    for (const [res, scope] of streams) {
      if (res.writableEnded) continue
      if (id === null || scope === 'admin' || scope === id) res.write('data: ' + kind + '\n\n')
    }
  }
  onConfigChange((next, prev) => {
    if (next.chat.name !== prev?.chat?.name || next.chat.avatar !== prev?.chat?.avatar) notify(null, 'profile')
  })
  const sweep = () => pruneChat().catch(err => logger.warn('聊天文件清理失败', { error: err.message }))
  setInterval(sweep, 3600000).unref()
  setTimeout(sweep, 10000).unref()
  router.use((req, res, next) => {
    res.set('Cache-Control', 'private, no-store')
    if (!config().enabled) return next(new ForbiddenError('在线客服暂未开放'))
    next()
  })

  function createRoom(req, res) {
    const id = randomUUID()
    const token = randomBytes(32).toString('base64url')
    const now = Date.now()
    const name = guestName(id)
    sql('INSERT INTO chat_rooms(id,token,name,created,expires) VALUES(?,?,?,?,?)')
      .run(id, token, name, now, now + config().hours * 3600000)
    notify(id)
    res.json({ id, token })
  }
  router.use('/admin', requireAuth)
  router.post('/admin/create', createRoom)
  router.get('/admin/rooms', (req, res) => {
    const rooms = sql(`SELECT r.*, coalesce(m.created,r.created) AS updated,
      coalesce(m.filename,substr(m.text,1,64),'') AS preview,
      (SELECT count(*) FROM chat_messages WHERE room=r.id AND sender='guest' AND id>r.admin_read) AS unread
      FROM chat_rooms r LEFT JOIN chat_messages m ON m.id=(SELECT max(id) FROM chat_messages WHERE room=r.id)
      ORDER BY updated DESC`).all()
    res.json({ sound: config().sound, rooms: rooms.map(r => ({ ...r, name: adminLabel(r), active: !!active(r), online: online(r.id) })) })
  })
  router.use('/guest', (req, res, next) => {
    const room = sql('SELECT * FROM chat_rooms WHERE token=?').get(req.get('X-Chat-Token') || '')
    activeOnly(room)
    req.guestRoom = room
    next()
  })

  router.post('/guest/nickname', (req, res) => {
    const nickname = typeof req.body?.nickname === 'string' ? req.body.nickname.trim() : ''
    if (!nickname || [...nickname].length > 20 || /[\p{Cc}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069]/u.test(nickname) || !/[^\s\p{Cf}]/u.test(nickname)) {
      throw new BadRequestError('昵称须为 1 至 20 个字符，不能包含换行或控制字符')
    }
    const { id } = req.guestRoom
    sql('UPDATE chat_rooms SET nickname=? WHERE id=?').run(nickname, id)
    notify(id)
    res.json({ nickname })
  })

  router.get(['/admin/profile', '/guest/profile'], (req, res) => {
    const { name, avatar } = config()
    res.json({ name, avatar })
  })

  router.get(['/admin/events', '/guest/events'], (req, res) => {
    const scope = req.guestRoom?.id || 'admin'
    if (streams.size >= 300 || [...streams.values()].filter(s => s === scope).length >= 12) throw new TooManyRequestsError()
    res.set({ 'Content-Type': 'text/event-stream', 'X-Accel-Buffering': 'no' })
    res.write('data: ready\n\n')
    streams.set(res, scope)
    const heartbeat = setInterval(() => {
      if (!config().enabled || (req.guestRoom && !active(req.guestRoom))) return res.end()
      res.write(': ping\n\n')
    }, 15000)
    const expiry = setTimeout(() => res.end(), 10 * 60000)
    res.on('close', () => {
      clearInterval(heartbeat)
      clearTimeout(expiry)
      streams.delete(res)
      if (!online(scope)) notify(scope === 'admin' ? null : scope, 'presence')
    })
    if (scope === 'admin') {
      for (const [client, key] of streams) if (key !== 'admin') client.write('data: presence\n\n')
    } else notify(scope, 'presence')
  })

  const chat = express.Router({ mergeParams: true })
  router.use('/admin/room/:room', chat)
  router.use('/guest/room', chat)
  chat.use((req, res, next) => {
    req.room = req.guestRoom || roomById(req.params.room)
    if (!req.room) throw new NotFoundError('会话不存在')
    req.sender = req.guestRoom ? 'guest' : 'admin'
    next()
  })
  chat.get('/', (req, res) => {
    const r = req.room, guest = !!req.guestRoom
    const before = Number(req.query.before) || Number.MAX_SAFE_INTEGER
    const rows = sql('SELECT * FROM chat_messages WHERE room=? AND id<? ORDER BY id DESC LIMIT 101').all(r.id, before)
    const c = config()
    const messages = rows.slice(0, 100).reverse().map(({ attachment, ...m }) => ({
      ...m, available: !!attachment && m.created + c.fileDays * day > Date.now()
    }))
    res.json({ messages, more: rows.length > 100, active: !!active(r), expires: r.expires,
      online: online(guest ? 'admin' : r.id), read: guest ? r.admin_read : r.guest_read,
      name: guest ? c.name : adminLabel(r), guestName: guest ? r.nickname || guestName(r.id) : adminLabel(r),
      nickname: r.nickname,
      welcome: c.welcome, images: !guest || c.images,
      files: !guest || c.files, fileMB: c.fileMB, fileDays: c.fileDays, sound: c.sound })
  })
  chat.post('/read', (req, res) => {
    const column = req.guestRoom ? 'guest_read' : 'admin_read'
    const id = Number(req.body.id)
    if (Number.isSafeInteger(id) && id > req.room[column] && sql('SELECT 1 FROM chat_messages WHERE id=? AND room=?').get(id, req.room.id)) {
      sql('UPDATE chat_rooms SET ' + column + '=? WHERE id=?').run(id, req.room.id)
      notify(req.room.id, 'read')
    }
    res.sendStatus(204)
  })
  chat.get('/file/:id', asyncHandler(async (req, res) => {
    const m = sql('SELECT * FROM chat_messages WHERE room=? AND id=?').get(req.room.id, req.params.id)
    if (!m?.attachment || m.created + config().fileDays * day <= Date.now()) throw new NotFoundError('附件已过期或不存在')
    const file = filePath(m.attachment)
    await fs.access(file).catch(() => { throw new NotFoundError('附件已清理') })
    res.set({ 'Content-Type': m.image || 'application/octet-stream', 'X-Content-Type-Options': 'nosniff',
      'Content-Disposition': contentDisposition(m.filename, false) })
    res.sendFile(file, { dotfiles: 'allow', cacheControl: false })
  }))
  function send(req, res, text, file = {}) {
    activeOnly(roomById(req.room.id))
    if (!config().enabled) throw new ForbiddenError('在线客服暂未开放')
    const result = sql('INSERT INTO chat_messages(room,sender,created,text,filename,bytes,attachment,image) VALUES(?,?,?,?,?,?,?,?)')
      .run(req.room.id, req.sender, Date.now(), text, file.name || null, file.size || null, file.key || null, file.image || null)
    notify(req.room.id, 'message')
    res.json({ id: Number(result.lastInsertRowid) })
  }
  chat.post('/text', (req, res) => {
    const value = String(req.body.text || '').trim()
    if (!value || value.length > 5000) throw new BadRequestError('请输入 1 至 5000 个字符')
    send(req, res, value)
  })
  chat.post('/upload', asyncHandler(async (req, res) => {
    activeOnly(req.room)
    const c = config()
    const drive = !req.guestRoom && req.body?.path ? normalizeVirtual(req.body.path) : null
    let name, size, input
    if (drive) {
      ctx.auth.assertFolderAccess(req, drive)
      const st = await ctx.repo.stat(drive)
      if (!st || st.isDir) throw new BadRequestError('请选择单个文件')
      name = validateName(st.name)
      size = st.size
    } else {
      if (!req.is('application/octet-stream')) throw new BadRequestError('无效的附件请求')
      name = validateName(req.query.name)
      size = Number(req.get('content-length'))
    }
    if (!Number.isSafeInteger(size) || size <= 0 || size > c.fileMB * MB) throw new PayloadTooLargeError('请选择非空且不超过 ' + c.fileMB + ' MB 的文件')
    const used = sql('SELECT coalesce(sum(bytes),0) AS n FROM chat_messages WHERE attachment IS NOT NULL').get().n
    if (used + reserved + size > 2048 * MB) throw new PayloadTooLargeError('聊天临时空间已满')
    if (req.guestRoom && !c.images && !c.files) throw new ForbiddenError('客服已关闭附件上传')
    const key = randomUUID()
    const file = filePath(key)
    reserved += size
    try {
      await fs.mkdir(folder(), { recursive: true, mode: 0o700 })
      input = drive ? (await ctx.repo.read(drive)).stream : req
      let bytes = 0, head = Buffer.alloc(0)
      const check = new Transform({ transform(chunk, enc, callback) {
        bytes += chunk.length
        if (bytes > size) return callback(new PayloadTooLargeError('文件大小不匹配'))
        if (head.length < 16) head = Buffer.concat([head, chunk.subarray(0, 16 - head.length)])
        callback(null, chunk)
      } })
      await pipeline(input, check, createWriteStream(file, { flags: 'wx', mode: 0o600 }))
      if (bytes !== size) throw new BadRequestError('文件未完整上传')
      const image = imageType(head)
      if (req.guestRoom && !(image ? c.images : c.files)) throw new ForbiddenError('客服未开启此类附件')
      send(req, res, '', { key, size, image, name })
    } catch (err) {
      await fs.rm(file, { force: true })
      throw err
    } finally { reserved -= size }
  }))

  router.post('/admin/manage/:room', asyncHandler(async (req, res) => {
    const id = req.params.room
    if (!roomById(id)) throw new NotFoundError('会话不存在')
    switch (req.body.action) {
      case 'rename': {
        const name = String(req.body.name || '').trim()
        if (!name || name.length > 40) throw new BadRequestError('备注长度为 1 至 40 个字符')
        sql('UPDATE chat_rooms SET name=? WHERE id=?').run(name, id)
        break
      }
      case 'delete':
      case 'end': {
        // 先停用链接，阻止清理附件期间有新消息写入。
        sql('UPDATE chat_rooms SET closed=1 WHERE id=?').run(id)
        for (const [client, key] of streams) if (key === id && !client.writableEnded) client.end('data: ended\n\n')
        if (req.body.action === 'delete') {
          await removeFiles(sql('SELECT id,attachment FROM chat_messages WHERE room=? AND attachment IS NOT NULL').all(id))
          sql('DELETE FROM chat_messages WHERE room=?').run(id)
          sql('DELETE FROM chat_rooms WHERE id=?').run(id)
        }
        break
      }
      case 'clear': {
        const rows = sql('SELECT id,attachment FROM chat_messages WHERE room=? ORDER BY id').all(id)
        await removeFiles(rows)
        if (rows.length) sql('DELETE FROM chat_messages WHERE room=? AND id<=?').run(id, rows.at(-1).id)
        break
      }
      default: throw new BadRequestError('无效操作')
    }
    notify(id, req.body.action)
    res.sendStatus(204)
  }))
  return router
}
