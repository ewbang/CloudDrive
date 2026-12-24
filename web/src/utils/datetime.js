/**
 * 全站统一的时间展示格式：2026-11-12 21:09:38
 * 本地时区、24 小时制、补零到秒；不做相对时间换算，也不随系统 locale 变化。
 * 需要「只到分钟」或「只到日期」时，请显式截断（见 formatDateTimeShort / formatDay），
 * 不要再引入 toLocaleString，因为它输出的分隔符和位数各浏览器/系统都不一样。
 */

const pad2 = n => String(n).padStart(2, '0')

/** 任意时间输入（Date / ISO 字符串 / 毫秒时间戳）→ Date；非法值返回 null。 */
export function toDate(value) {
  if (value === null || value === undefined || value === '') return null
  const d = value instanceof Date ? value : new Date(value)
  return Number.isNaN(d.getTime()) ? null : d
}

/** 2026-11-12 21:09:38 */
export function formatDateTime(value) {
  const d = toDate(value)
  if (!d) return '-'
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} `
    + `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`
}

/** 2026-11-12 21:09 —— 仅用于卡片等宽度极窄、已另有完整时间可看的位置。 */
export function formatDateTimeShort(value) {
  const d = toDate(value)
  if (!d) return '-'
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} `
    + `${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

/** 2026-11-12 —— 仅用于日期选择器回填等确实只需要日期的场景。 */
export function formatDay(value) {
  const d = toDate(value)
  if (!d) return ''
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

/** 本地时区的 YYYY-MM-DD，替代 toISOString().slice(0,10)（后者会把凌晨 8 点前的日期退一天）。 */
export function localDayString(value = new Date()) {
  const d = toDate(value)
  if (!d) return ''
  return formatDay(d)
}
