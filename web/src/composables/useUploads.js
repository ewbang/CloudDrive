import { reactive, markRaw, shallowRef } from 'vue'
import { uploadFile, filesApi } from '../api/index.js'
import { toast, describeError } from './useToast.js'

/**
 * ============================================================================
 *  useUploads —— 前端上传并发队列与节流
 * ============================================================================
 * 本 composable 维护一个「上传任务队列」，采用【文件级并发 + 单文件串行分片】模型：
 *
 * ── 并发模型 ──────────────────────────────────────────────────────────────
 * pump() 是一个自驱动的调度器：维护 active 计数，凑满 maxConcurrent（默认 3，
 * 来自「设置 → 上传 → 并发上传数」）就停止派发，每当有任务结束再补位。
 * 注意：并发只到「文件」这一层。单个大文件的分片上传在 api 层是逐个 await 的
 * （串行），所以大文件的速度约等于单连接带宽；如要提速需把分片改成并行（后端
 * 已用 Set 记录分片、合并按 index 拼，支持乱序并行，前端尚未启用）。
 *
 * ── 为何必须节流（否则前端也会制造 O(n²) 退化）──────────────────────────
 * 批量上传（数千文件）时，每个任务的 onProgress 每秒可触发数十次。若每次进度跳变
 * 都直接赋值，Vue 会立即失效上传统计（computed）并重新遍历【全部任务】重算进度，
 * 接着 UploadPanel 的 v-for 要 diff【数千个 DOM 节点】——主线程被占满后，XHR 的
 * progress/done 回调排队延迟，上传反而更慢。
 * 因此这里做两层节流：
 *   • PROGRESS_THROTTLE(120ms)：单任务进度落库节流，避免高频 set。
 *   • STATS_THROTTLE(150ms)：汇总重算用 shallowRef + setTimeout 合并，丢弃中间帧。
 *
 * ── 目录创建去重 ──────────────────────────────────────────────────────────
 * ensuredDirs 记录「已尝试创建过的目录」，避免数万文件的文件夹树对每一层目录都发
 * mkdir（重复且浪费请求）。遇到 CONFLICT/409（目录已存在）视为成功，不抛错。
 *
 * 数据全部存在 reactive([]) 中，任务结束后由调用方通过 clearFinished 清理。
 * ============================================================================
 */

// 批量上传（数千文件）时，每个任务的 onProgress 每秒可触发数十次。
// 若每次都被赋值，Vue 会立刻失效上传统计并重算整个任务列表，主线程被占满后
// 反而拖慢上传。这里对「进度落库」和「汇总重算」分别做节流。
const PROGRESS_THROTTLE = 120
const STATS_THROTTLE = 150

export function useUploads({ getTargetPath, getSite, onFinished }) {
  const tasks = reactive([])
  let active = 0
  let seq = 0
  // 统计快照：shallowRef + 节流重算，避免每帧遍历数千项任务
  const stats = shallowRef({ total: 0, done: 0, failed: 0, progress: 0, active: 0, finished: false })
  let statsTimer = null
  // 同一目录只尝试创建一次，避免数万个文件的文件夹树产生大量重复 mkdir
  const ensuredDirs = new Set()

  function computeStats() {
    const total = tasks.length
    let done = 0
    let failed = 0
    let sum = 0
    for (const t of tasks) {
      if (t.status === 'done') done++
      else if (t.status === 'error' || t.status === 'canceled') failed++
      sum += t.progress
    }
    return {
      total,
      done,
      failed,
      progress: total ? sum / total : 0,
      active,
      finished: total > 0 && done + failed === total
    }
  }

  function flushStats() {
    clearTimeout(statsTimer)
    statsTimer = null
    stats.value = computeStats()
  }

  function scheduleStats(immediate = false) {
    if (immediate) { flushStats(); return }
    if (statsTimer) return
    statsTimer = setTimeout(flushStats, STATS_THROTTLE)
  }

  function enqueue(entries, targetPath = getTargetPath()) {
    for (const entry of entries) {
      const relative = entry.relative || entry.file?.name || ''
      const name = entry.file?.name || relative.split('/').filter(Boolean).pop() || 'untitled'
      tasks.push({
        id: ++seq,
        file: entry.file ? markRaw(entry.file) : null,
        emptyDir: !!entry.emptyDir,
        name,
        relative,
        targetPath,
        progress: 0,
        status: 'queued',
        // 失败原因分三层保存：error 给人看的一句话，errorDetail 排查用的 code/HTTP/原文，
        // errorCode 供后续按类型做差异化处理（例如 401 直接引导重新登录）。
        error: '',
        errorCode: '',
        errorStatus: 0,
        errorDetail: '',
        uploadId: null,
        controller: null
      })
    }
    scheduleStats(true)
    pump()
  }

  async function pump() {
    const limit = Math.max(1, Number(getSite()?.upload?.maxConcurrent) || 3)
    while (active < limit) {
      const task = tasks.find(t => t.status === 'queued')
      if (!task) break
      active++
      run(task).finally(() => { active--; scheduleStats(); pump() })
    }
  }

  async function ensureEmptyDir(task) {
    const parts = task.relative.split('/').filter(Boolean)
    let current = task.targetPath
    for (const part of parts) {
      const key = current + '/' + part
      if (!ensuredDirs.has(key)) {
        try { await filesApi.mkdir(current, part) }
        catch (err) { if (err.code !== 'CONFLICT' && err.status !== 409) throw err }
        ensuredDirs.add(key)
      }
      current = (current === '/' ? '' : current) + '/' + part
    }
  }

  async function run(task) {
    task.status = 'uploading'
    task.error = ''
    task.errorCode = ''
    task.errorStatus = 0
    task.errorDetail = ''
    scheduleStats()
    const controller = new AbortController()
    task.controller = markRaw(controller)
    let lastProgressAt = 0
    try {
      let result
      if (task.emptyDir) await ensureEmptyDir(task)
      else {
        const site = getSite()
        result = await uploadFile({
          file: task.file,
          path: task.targetPath,
          name: task.name,
          relative: task.relative,
          conflict: site?.upload?.conflictStrategy,
          chunkSize: Number(site?.upload?.chunkSize) || 0,
          resumeId: task.uploadId,
          onSession: id => { task.uploadId = id },
          onProgress: p => {
            const now = Date.now()
            if (now - lastProgressAt < PROGRESS_THROTTLE) return
            lastProgressAt = now
            task.progress = Math.max(0, Math.min(1, p))
            scheduleStats()
          },
          signal: controller.signal
        })
      }
      task.progress = 1
      task.status = 'done'
      task.uploadId = null
      scheduleStats()
      if (!result?.skipped) onFinished?.(result?.path || [task.targetPath, task.relative].join('/').replace(/\/{2,}/g, '/'))
    } catch (err) {
      if (err.code === 'ABORTED') {
        task.status = 'canceled'
        task.error = '已取消'
        task.errorDetail = 'ABORTED · 由用户取消'
      } else {
        // 失败原因必须落到任务上：面板要逐个文件展示「为什么失败」，
        // 只给「失败」两个字等于什么都没说。progress 用来区分「没连上」和「传到一半断了」。
        const info = describeError(err, { progress: task.progress })
        task.status = 'error'
        task.error = info.reason
        task.errorCode = info.code
        task.errorStatus = info.status
        task.errorDetail = info.detail
        // 空文件在浏览器侧读不到内容时只会抛网络错误，补一句更贴近实际的提示，
        // 否则用户会以为是网络问题而反复重试。
        if (task.file && !task.file.size && info.code === 'NETWORK_ERROR') {
          task.error = '文件内容为空（0 字节）或已无法读取，请确认源文件仍存在'
        }
      }
      scheduleStats()
    }
  }

  function cancel(id) {
    const task = tasks.find(t => t.id === id)
    if (!task) return
    if (task.status === 'uploading') {
      task.controller?.abort()
      if (task.uploadId) filesApi.uploadCancel(task.uploadId).catch(() => {})
    } else if (task.status === 'queued') task.status = 'canceled'
    scheduleStats()
  }

  function cancelAll() {
    for (const t of tasks) if (t.status === 'uploading' || t.status === 'queued') cancel(t.id)
    scheduleStats(true)
  }

  function retry(id) {
    const task = tasks.find(t => t.id === id)
    if (!task || !['error', 'canceled'].includes(task.status)) return
    task.status = 'queued'
    task.error = ''
    task.errorCode = ''
    task.errorStatus = 0
    task.errorDetail = ''
    scheduleStats()
    pump()
  }

  function retryFailed() {
    for (const t of tasks) if (t.status === 'error') retry(t.id)
  }

  function remove(id) {
    const i = tasks.findIndex(t => t.id === id)
    if (i >= 0) tasks.splice(i, 1)
    scheduleStats(true)
  }

  /**
   * 清空所有「已结束」的任务：完成、已取消、失败。
   *
   * 早期只清完成与取消，失败项会永久留在列表里——它既不会被自动回收，
   * 也没有批量入口，只能逐个点。失败项的价值在于「重试」，一旦用户决定
   * 不再重试，就应该能一次性丢掉。仍在排队或上传中的任务不受影响。
   */
  function clearFinished() {
    for (let i = tasks.length - 1; i >= 0; i--) {
      if (['done', 'canceled', 'error'].includes(tasks[i].status)) tasks.splice(i, 1)
    }
    ensuredDirs.clear()
    scheduleStats(true)
  }

  return { tasks, stats, enqueue, cancel, cancelAll, retry, retryFailed, remove, clearFinished }
}

export { toast }
