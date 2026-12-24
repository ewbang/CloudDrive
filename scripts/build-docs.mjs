/**
 * 把 README.md 渲染成可发布的静态文档站（GitHub Pages 用）。
 *
 * 设计要点：
 *  • 零运行时依赖、零外部请求：样式、脚本全部内联，Actions 构建完就是一个
 *    index.html 加几张截图，不依赖 CDN，内网/离线镜像也能直接用；
 *  • 单一信息源：内容只来自 README.md，改文档不用改两处，避免文档站与仓库漂移；
 *  • 视觉与产品对齐：沿用 Web 端的皇家蓝、收敛的圆角与阴影，不引入第三套设计语言。
 *
 * 用法：node scripts/build-docs.mjs   → 输出到 docs-dist/
 * 依赖：marked（构建期安装，不进运行时依赖）
 */
import fs from 'node:fs/promises'
import path from 'node:path'
import { marked } from 'marked'

const ROOT = process.cwd()
const SRC = path.join(ROOT, 'README.md')
const ASSETS = path.join(ROOT, 'docs')
const OUT = path.join(ROOT, 'docs-dist')
const REPO = 'https://github.com/ewbang/CloudDrive'

marked.setOptions({ gfm: true, breaks: false, headerIds: false, mangle: false })

const escapeHtml = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))
const stripTags = s => s.replace(/<[^>]+>/g, '').replace(/&[a-z]+;/g, m => ({ '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"' }[m] || m))

/** 标题转锚点：保留中英文与数字，其余折叠为连字符（中文锚点在浏览器里同样可用） */
function slugify(text, used) {
  let base = text.trim().toLowerCase()
    .replace(/[`*_~]/g, '')
    .replace(/[^\p{Script=Han}a-z0-9\s-]/gu, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
  if (!base) base = 'section'
  let id = base
  let i = 2
  while (used.has(id)) id = `${base}-${i++}`
  used.add(id)
  return id
}

/** 给 h2/h3 加 id，同时收集目录 */
function decorateHeadings(html) {
  const used = new Set()
  const toc = []
  const out = html.replace(/<h([23])>([\s\S]*?)<\/h\1>/g, (_m, level, inner) => {
    const text = stripTags(inner).trim()
    const id = slugify(text, used)
    if (level === '2') toc.push({ level: 2, id, text })
    else toc.push({ level: 3, id, text })
    return `<h${level} id="${id}"><a class="anchor" href="#${id}" aria-label="锚点链接">#</a>${inner}</h${level}>`
  })
  return { html: out, toc }
}

/** 表格需要横向滚动容器；直接给 table 加 overflow 在部分浏览器上会破坏 sticky 表头 */
function wrapTables(html) {
  return html.replace(/<table>/g, '<div class="table-wrap"><table>').replace(/<\/table>/g, '</table></div>')
}

/** 外链新窗口打开；仓库内相对路径改指向 GitHub，避免站点上 404 */
function fixLinks(html) {
  return html
    .replace(/href="(https?:\/\/[^"]+)"/g, (m, url) => (url.startsWith(REPO) ? m : `href="${url}" target="_blank" rel="noopener noreferrer"`))
    .replace(/href="(?!https?:|#|mailto:)([^"]+\.(?:md|mjs|js|json|ya?ml|example|txt))"/g, (_m, p) => `href="${REPO}/blob/main/${p}" target="_blank" rel="noopener noreferrer"`)
    .replace(/href="(?!https?:|#|mailto:)(LICENSE)"/g, `href="${REPO}/blob/main/LICENSE" target="_blank" rel="noopener noreferrer"`)
}

/** README 里的截图走 docs/ 目录，产物里把前缀去掉（资源被平铺复制到根） */
function fixImages(html) {
  return html.replace(/src="(?:\.\/)?docs\/([^"]+)"/g, 'src="$1"')
}

/**
 * 把 shields.io 徽章换成内联小标签。
 * 原因：徽章是唯一的外链资源，一旦图片域名被墙或离线，README 顶上就挂一排裂图标；
 * 换成 HTML 后文档站真正零外部请求，颜色也能跟主题走。
 */
const NAMED_COLORS = { blue: '#1c4fa8', green: '#15764f', brightgreen: '#3fb950', yellow: '#d4a017', orange: '#d97706', red: '#c0392f', lightgrey: '#8b949e', gray: '#6b7280' }

function renderBadges(html) {
  return html.replace(/<img[^>]*src="https:\/\/img\.shields\.io\/badge\/([^"]+)"[^>]*>/g, (m, raw) => {
    const parts = raw.split('?')[0].split('-').map(decodeURIComponent)
    const color = parts.length >= 3 ? parts.pop() : 'blue'
    const label = parts.length >= 2 ? parts.shift() : ''
    const message = parts.join('-')
    const hex = NAMED_COLORS[color] || (/^[0-9a-f]{3,8}$/i.test(color) ? `#${color}` : NAMED_COLORS.blue)
    return `<span class="badge" style="--badge-color:${hex}">${label ? `<span class="badge-label">${escapeHtml(label)}</span>` : ''}<span class="badge-value">${escapeHtml(message)}</span></span>`
  })
}

function buildToc(toc) {
  const items = toc.filter(t => t.level === 2 || t.level === 3)
  // 「目录」这一节本身没有信息量，跳过
  const list = items.filter(t => t.text !== '目录')
  return list.map(t => {
    const cls = t.level === 3 ? ' class="h3"' : ''
    return `<a href="#${t.id}"${cls} data-target="${t.id}">${escapeHtml(t.text)}</a>`
  }).join('\n      ')
}

const CSS = `
:root{
  --bg:#f6f8fb; --surface:#ffffff; --surface-2:#f1f4f9; --border:#e3e8f0; --border-strong:#c9d1de;
  --text:#1a2330; --text-soft:#4b5568; --text-muted:#667185;
  --primary:#1c4fa8; --primary-hover:#163f8a; --primary-soft:rgba(28,79,168,.08);
  --accent:#a9781f; --accent-soft:rgba(169,120,31,.10);
  --code-bg:#f4f6fa; --shadow:0 2px 8px rgba(20,32,54,.06); --shadow-lg:0 18px 48px rgba(20,32,54,.10);
  --radius:12px; --radius-sm:8px; --radius-xs:6px;
  --font:system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","HarmonyOS Sans SC","MiSans","Microsoft YaHei UI","Microsoft YaHei","Noto Sans CJK SC",Roboto,Arial,sans-serif;
  --mono:"SFMono-Regular",ui-monospace,"JetBrains Mono","Cascadia Code",Menlo,Consolas,"Liberation Mono",monospace;
}
html[data-theme="dark"]{
  --bg:#0f1620; --surface:#151d28; --surface-2:#1b2532; --border:#26313f; --border-strong:#34414f;
  --text:#e8edf5; --text-soft:#b3bdcb; --text-muted:#8e99a8;
  --primary:#7aa5eb; --primary-hover:#9dbcf2; --primary-soft:rgba(122,165,235,.14);
  --accent:#d6a44a; --accent-soft:rgba(214,164,74,.14);
  --code-bg:#111a24; --shadow:0 2px 8px rgba(0,0,0,.35); --shadow-lg:0 18px 48px rgba(0,0,0,.45);
}
*{box-sizing:border-box}
html{scroll-behavior:smooth}
body{margin:0;background:var(--bg);color:var(--text);font-family:var(--font);font-size:15px;line-height:1.75;-webkit-font-smoothing:antialiased}
a{color:var(--primary);text-decoration:none}
a:hover{color:var(--primary-hover);text-decoration:underline}

/* 顶栏 */
.topbar{position:sticky;top:0;z-index:30;display:flex;align-items:center;gap:14px;height:60px;padding:0 22px;
  background:color-mix(in srgb,var(--surface) 88%,transparent);backdrop-filter:blur(10px);border-bottom:1px solid var(--border)}
.brand{display:flex;align-items:center;gap:10px;font-weight:650;color:var(--text);font-size:15px}
.brand:hover{text-decoration:none}
.brand-mark{width:30px;height:30px;border-radius:9px;background:var(--primary);color:#fff;display:grid;place-items:center;flex:none}
.brand-sub{font-weight:400;color:var(--text-muted);font-size:12.5px;padding-left:10px;border-left:1px solid var(--border)}
.topnav{margin-left:auto;display:flex;align-items:center;gap:6px}
.topnav a{display:inline-flex;align-items:center;gap:6px;height:34px;padding:0 11px;border-radius:var(--radius-xs);
  color:var(--text-soft);font-size:13.5px;border:1px solid transparent}
.topnav a:hover{background:var(--surface-2);color:var(--text);text-decoration:none;border-color:var(--border)}
.topnav a.primary{background:var(--primary);color:#fff;border-color:var(--primary)}
.topnav a.primary:hover{background:var(--primary-hover);color:#fff}
.theme-btn{width:34px;height:34px;display:grid;place-items:center;border:1px solid var(--border);border-radius:var(--radius-xs);
  background:var(--surface);color:var(--text-soft);cursor:pointer}
.theme-btn:hover{color:var(--text);border-color:var(--border-strong)}

/* 布局 */
.shell{display:grid;grid-template-columns:264px minmax(0,1fr);gap:34px;max-width:1180px;margin:0 auto;padding:26px 22px 80px}
.side-wrap{position:sticky;top:86px;align-self:start;max-height:calc(100dvh - 110px)}
.side{max-height:inherit;overflow:auto;padding-right:6px}
.side-title{display:block;font-size:11.5px;font-weight:650;letter-spacing:.08em;color:var(--text-muted);text-transform:uppercase;margin:0 0 10px 10px;cursor:default}
.side-title::-webkit-details-marker{display:none}
.side-title{list-style:none}
.side-caret{display:none}
.side nav{display:flex;flex-direction:column;gap:1px;border-left:1px solid var(--border);padding-left:0}
.side nav a{display:block;padding:5px 10px 5px 12px;margin-left:-1px;border-left:2px solid transparent;
  color:var(--text-soft);font-size:13.5px;line-height:1.5;border-radius:0 6px 6px 0}
.side nav a:hover{background:var(--surface-2);color:var(--text);text-decoration:none}
.side nav a.h3{padding-left:24px;font-size:13px;color:var(--text-muted)}
.side nav a.active{border-left-color:var(--primary);color:var(--primary);background:var(--primary-soft);font-weight:600}

/* 正文 */
.article{background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);box-shadow:var(--shadow);padding:34px 40px 44px;min-width:0}
.article>h1:first-child{font-size:30px;letter-spacing:-.02em;margin:0 0 6px}
.article h1+ p{font-size:15.5px;color:var(--text-soft)}
.article h1{font-size:28px;line-height:1.3;font-weight:680;letter-spacing:-.01em;margin:0 0 18px}
.article h2{font-size:21px;line-height:1.35;font-weight:660;letter-spacing:-.01em;margin:40px 0 14px;padding-top:20px;border-top:1px solid var(--border);position:relative}
.article h2:first-of-type{border-top:0;padding-top:0;margin-top:8px}
.article h3{font-size:16.5px;font-weight:640;margin:26px 0 10px}
.article h4{font-size:15px;font-weight:640;margin:20px 0 8px}
.article p{margin:0 0 14px;color:var(--text-soft)}
.article strong{color:var(--text);font-weight:640}
.article ul,.article ol{margin:0 0 14px;padding-left:22px;color:var(--text-soft)}
.article li{margin:5px 0}
.article li::marker{color:var(--text-muted)}
.article img{max-width:100%;height:auto;display:block;margin:18px 0;border:1px solid var(--border);border-radius:var(--radius-sm)}
.article hr{border:0;border-top:1px solid var(--border);margin:30px 0}
.article blockquote{margin:16px 0;padding:12px 16px;background:var(--accent-soft);border-left:3px solid var(--accent);
  border-radius:0 var(--radius-xs) var(--radius-xs) 0;color:var(--text-soft)}
.article blockquote p:last-child{margin-bottom:0}
.article code{font-family:var(--mono);font-size:.9em;padding:2px 6px;border-radius:5px;background:var(--surface-2);border:1px solid var(--border);color:var(--text)}
.article pre{position:relative;margin:14px 0 18px;padding:14px 16px;background:var(--code-bg);border:1px solid var(--border);
  border-radius:var(--radius-sm);overflow:auto;line-height:1.6}
.article pre code{padding:0;border:0;background:none;font-size:12.9px;white-space:pre}
.table-wrap{overflow-x:auto;margin:14px 0 18px;border:1px solid var(--border);border-radius:var(--radius-sm)}
.article table{border-collapse:collapse;width:100%;font-size:13.8px}
.article th,.article td{padding:9px 13px;text-align:left;border-bottom:1px solid var(--border);vertical-align:top}
.article th{background:var(--surface-2);color:var(--text);font-weight:640;white-space:nowrap}
.article tr:last-child td{border-bottom:0}
.article td code{white-space:nowrap}
.anchor{position:absolute;left:-20px;top:50%;transform:translateY(-50%);color:var(--border-strong);opacity:0;
  font-weight:400;text-decoration:none;font-size:16px}
.article h2:hover .anchor,.article h3:hover .anchor{opacity:1}
.anchor:hover{color:var(--primary);text-decoration:none}
.article h3 .anchor,.article h4 .anchor{display:none}

/* 徽章：README 的 shields.io 图片在构建时换成内联标签 */
.badge{display:inline-flex;align-items:stretch;margin:0 6px 6px 0;font-size:12.5px;line-height:1;
  border:1px solid var(--border);border-radius:5px;overflow:hidden;vertical-align:middle;font-family:var(--font)}
.article a .badge{color:inherit}
.badge-label{padding:5px 8px;background:var(--surface-2);color:var(--text-muted);font-weight:500}
.badge-value{padding:5px 8px;background:var(--badge-color);color:#fff;font-weight:600;letter-spacing:.01em}
/* mermaid 源码块：GitHub 会渲染成图，静态站没有渲染器，加一行说明避免误以为是乱码 */
.article pre:has(> code.language-mermaid){position:relative;padding-top:34px}
.article pre:has(> code.language-mermaid)::before{
  content:"架构图 · Mermaid 源码（GitHub 页面会自动渲染成图）";position:absolute;left:16px;top:10px;
  font-family:var(--font);font-size:11.5px;color:var(--text-muted);letter-spacing:.01em}

/* 页脚 */
.foot{max-width:1180px;margin:0 auto;padding:0 22px 46px;display:flex;flex-wrap:wrap;gap:12px;align-items:center;
  justify-content:space-between;color:var(--text-muted);font-size:13px}
.foot a{color:var(--text-soft)}

@media (max-width:1000px){
  .shell{grid-template-columns:1fr;gap:16px;padding-top:16px}
  .side-wrap{position:static;max-height:none}
  .side{max-height:none;border:1px solid var(--border);border-radius:var(--radius);
    background:var(--surface);padding:12px 14px;box-shadow:var(--shadow)}
  /* 手机端把目录收成折叠块：36 条目录整屏铺开会把正文顶到很下面 */
  .side-title{display:flex;align-items:center;gap:8px;margin:0;font-size:12px;color:var(--text-soft);cursor:pointer;
    letter-spacing:.04em;text-transform:none;font-weight:640}
  .side-caret{display:inline-block;margin-left:auto;font-size:12px;transition:transform .15s var(--ease, ease)}
  .side[open] .side-caret{transform:rotate(180deg)}
  .side[open] .side-title{margin-bottom:10px}
  .side nav{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:2px;border-left:0}
  .side nav a,.side nav a.h3{margin:0;border-left:0;border-radius:6px;padding:6px 9px;font-size:13px}
  .side nav a.active{background:var(--primary-soft)}
  .article{padding:22px 18px 30px;border-radius:var(--radius-sm)}
  .article h2{font-size:19px;margin-top:32px}
  .anchor{display:none}
}
@media (max-width:620px){
  .topbar{padding:0 14px;gap:8px}
  .brand-sub{display:none}
  .topnav a:not(.primary){display:none}
  .side nav{grid-template-columns:1fr}
  .article{font-size:14.5px}
}
@media print{
  .topbar,.side,.foot{display:none}
  .shell{display:block;padding:0}
  .article{border:0;box-shadow:none;padding:0}
}
`

const JS = `
(function(){
  var root=document.documentElement;
  var saved=null;
  try{saved=localStorage.getItem('cd-docs-theme')}catch(e){}
  var sysDark=window.matchMedia&&window.matchMedia('(prefers-color-scheme: dark)').matches;
  root.setAttribute('data-theme', saved || (sysDark?'dark':'light'));
  var btn=document.getElementById('themeBtn');
  function paint(){
    var dark=root.getAttribute('data-theme')==='dark';
    btn.innerHTML=dark?'<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>'
      :'<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/></svg>';
    btn.setAttribute('aria-label', dark?'切换到浅色':'切换到深色');
  }
  paint();
  btn.addEventListener('click',function(){
    var next=root.getAttribute('data-theme')==='dark'?'light':'dark';
    root.setAttribute('data-theme',next);
    try{localStorage.setItem('cd-docs-theme',next)}catch(e){}
    paint();
  });

  // 目录：桌面常驻展开，窄屏默认收起（点标题展开、点条目后自动收起）
  var tocBox=document.getElementById('tocBox');
  var narrow=window.matchMedia('(max-width:1000px)');
  function syncToc(){ if(!tocBox) return; tocBox.open = !narrow.matches }
  syncToc();
  if(narrow.addEventListener){ narrow.addEventListener('change', syncToc) }
  if(tocBox){
    [].forEach.call(tocBox.querySelectorAll('nav a'), function(a){
      a.addEventListener('click', function(){ if(narrow.matches) tocBox.open=false })
    });
  }

  // 目录高亮：取离视口顶部最近且已进入视野的标题
  var links=[].slice.call(document.querySelectorAll('.side nav a'));
  var map={};
  links.forEach(function(a){ map[a.dataset.target]=a });
  var heads=[].slice.call(document.querySelectorAll('.article h2[id], .article h3[id]'));
  if('IntersectionObserver' in window && heads.length){
    var io=new IntersectionObserver(function(entries){
      entries.forEach(function(en){
        if(en.isIntersecting){
          links.forEach(function(a){a.classList.remove('active')});
          var a=map[en.target.id];
          if(a){a.classList.add('active')}
        }
      });
    },{rootMargin:'-72px 0px -72% 0px',threshold:0});
    heads.forEach(function(h){io.observe(h)});
  }
})();
`

async function main() {
  let md = await fs.readFile(SRC, 'utf8')
  // 网页版有常驻侧边目录，README 里手写的「目录」小节会变成重复内容，构建时去掉。
  // 只影响产物，仓库里的 README 保持给 GitHub 阅读的形态。
  md = md.replace(/^## 目录[ \t]*\n[\s\S]*?(?=^## )/m, '')
  let html = marked.parse(md)
  const { html: withIds, toc } = decorateHeadings(html)
  html = wrapTables(fixLinks(fixImages(renderBadges(withIds))))

  const titleMatch = md.match(/^#\s+(.+)$/m)
  const title = titleMatch ? stripTags(titleMatch[1]).trim() : 'CloudDrive'

  const page = `<!DOCTYPE html>
<html lang="zh-CN" data-theme="light">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
<title>${escapeHtml(title)} · 文档</title>
<meta name="description" content="CloudDrive 文档：私有云盘的自托管部署、云存储接入、分享与下载链接、备份与故障排查。" />
<meta name="color-scheme" content="light dark" />
<link rel="icon" href="data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="#1c4fa8"/><path d="M10 19a4 4 0 0 1 .6-7.95A5.5 5.5 0 0 1 21.3 12.6 3.7 3.7 0 0 1 22 19.9H10z" fill="#fff"/></svg>')}" />
<style>${CSS}</style>
</head>
<body>
<header class="topbar">
  <a class="brand" href="#">
    <span class="brand-mark" aria-hidden="true">
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M17.5 19a4.5 4.5 0 0 0 .5-8.97A6.5 6.5 0 0 0 5.2 11.2 4 4 0 0 0 6 19h11.5z"/></svg>
    </span>
    CloudDrive
    <span class="brand-sub">文档</span>
  </a>
  <nav class="topnav">
    <a href="${REPO}" target="_blank" rel="noopener noreferrer">
      <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M12 2C6.48 2 2 6.58 2 12.26c0 4.53 2.87 8.37 6.84 9.73.5.1.68-.22.68-.49v-1.7c-2.78.62-3.37-1.37-3.37-1.37-.45-1.18-1.11-1.5-1.11-1.5-.91-.64.07-.62.07-.62 1 .07 1.53 1.06 1.53 1.06.89 1.56 2.34 1.11 2.91.85.09-.66.35-1.11.63-1.37-2.22-.26-4.56-1.14-4.56-5.07 0-1.12.39-2.03 1.03-2.75-.1-.26-.45-1.3.1-2.71 0 0 .84-.28 2.75 1.05A9.4 9.4 0 0 1 12 6.84c.85 0 1.71.12 2.51.35 1.91-1.33 2.75-1.05 2.75-1.05.55 1.41.2 2.45.1 2.71.64.72 1.03 1.63 1.03 2.75 0 3.94-2.34 4.81-4.57 5.06.36.32.68.94.68 1.9v2.82c0 .27.18.6.69.49A10.02 10.02 0 0 0 22 12.26C22 6.58 17.52 2 12 2z"/></svg>
      GitHub
    </a>
    <a href="${REPO}/releases" target="_blank" rel="noopener noreferrer">下载</a>
    <a class="primary" href="${REPO}/issues" target="_blank" rel="noopener noreferrer">反馈问题</a>
    <button class="theme-btn" id="themeBtn" type="button" aria-label="切换主题"></button>
  </nav>
</header>

<div class="shell">
  <aside class="side-wrap">
    <details class="side" id="tocBox" open>
      <summary class="side-title">目录<span class="side-caret" aria-hidden="true">▾</span></summary>
      <nav aria-label="文档目录">
        ${buildToc(toc)}
      </nav>
    </details>
  </aside>
  <main class="article">
${html}
  </main>
</div>

<footer class="foot">
  <span>CloudDrive · 属于你的私人云盘</span>
  <span>
    <a href="${REPO}/blob/main/README.md" target="_blank" rel="noopener noreferrer">在 GitHub 上编辑此页</a>
    · <a href="${REPO}" target="_blank" rel="noopener noreferrer">仓库</a>
  </span>
</footer>
<script>${JS}</script>
</body>
</html>
`

  await fs.rm(OUT, { recursive: true, force: true })
  await fs.mkdir(OUT, { recursive: true })
  await fs.writeFile(path.join(OUT, 'index.html'), page, 'utf8')
  await fs.writeFile(path.join(OUT, '.nojekyll'), '', 'utf8')

  // 截图等静态资源平铺复制（README 里是 docs/xxx.png，产物里改成 xxx.png）
  let copied = 0
  try {
    for (const name of await fs.readdir(ASSETS)) {
      const from = path.join(ASSETS, name)
      const st = await fs.stat(from)
      if (!st.isFile()) continue
      await fs.copyFile(from, path.join(OUT, name))
      copied++
    }
  } catch { /* 没有 docs/ 目录时忽略 */ }

  const bytes = (await fs.stat(path.join(OUT, 'index.html'))).size
  console.log(`文档已生成：docs-dist/index.html（${(bytes / 1024).toFixed(1)} KB，${toc.length} 个标题，复制 ${copied} 个静态资源）`)
}

main().catch(err => { console.error('生成文档失败：', err); process.exit(1) })
