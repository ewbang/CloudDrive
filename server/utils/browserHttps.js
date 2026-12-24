/**
 * 浏览器直传地址一律走 HTTPS。
 *
 * 为什么必须单独处理：生产环境的 CSP 是 `connect-src 'self' https: wss:`，明文 http 的
 * XHR / fetch 会在浏览器端被直接拦下（控制台报 "violates the following Content Security
 * Policy directive: connect-src"），而且 HTTPS 页面发 http 请求本身也会被混合内容策略阻止。
 * 典型症状是「本地开发能上传，部署到服务器后传不上去」——本地 dev server 不带这份 CSP。
 *
 * 为什么不跟随站点设置里的「使用 HTTPS 访问」：那个开关决定的是下载 / 预览 / 服务端管理
 * 请求的协议，用户可能因为自定义域名只有 HTTP 而关掉它。但四家对象存储的上传端点
 * （OSS / COS / KODO / USS 的官方域名）都支持 HTTPS，直传是浏览器发起的，没有走 HTTP
 * 的余地，因此这里恒定升级为 https，与开关无关。
 */

/** 只替换协议头，其余部分（host / path / query / 签名）原样保留。 */
export function forceHttpsUrl(url) {
  const s = String(url || '')
  return /^http:\/\//i.test(s) ? 'https://' + s.slice(7) : s
}
