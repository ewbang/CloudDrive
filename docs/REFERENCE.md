# CloudDrive 使用与部署手册

[返回快速开始](../README.md)

**自托管的文件存储与共享平台。** 单进程 + 内置 SQLite 即可运行，不依赖 Redis、MySQL 或对象存储网关。文件落在自有磁盘或私有对象存储桶，分享、鉴权、审计与备份全程不经第三方。

![Node](https://img.shields.io/badge/Node-%3E%3D22.5-339933?logo=node.js&logoColor=white)
![Vue](https://img.shields.io/badge/Vue-3.5-42b883?logo=vue.js&logoColor=white)
![Express](https://img.shields.io/badge/Express-4-000000?logo=express&logoColor=white)
![SQLite](https://img.shields.io/badge/SQLite-node%3Asqlite-003B57?logo=sqlite&logoColor=white)
[![License](https://img.shields.io/badge/license-MIT-blue)](../LICENSE)

![CloudDrive 登录页](screenshot-login.png)

> **English** — CloudDrive is a self-hosted file storage and sharing platform built with Vue 3 and Express. It runs on Node's built-in SQLite, stores files on local disk or on Alibaba Cloud OSS / Tencent Cloud COS / Qiniu KODO / Upyun USS, and provides online preview, encrypted folders, auditable share links, and hot-reloadable settings.

---

## 目录

- [概览](#概览)
- [界面预览](#界面预览)
- [快速开始](#快速开始)
  - [Docker 首次启动](#docker-首次启动)
  - [Docker 更新升级](#docker-更新升级)
- [配置](#配置)
- [上传与直传](#上传与直传)
- [分享与下载](#分享与下载)
- [部署与运维](#部署与运维)
- [数据与备份](#数据与备份)
- [API 概览](#api-概览)
- [项目结构](#项目结构)
- [测试与验证](#测试与验证)
- [文档站](#文档站)
- [故障排查](#故障排查)
- [常见问题](#常见问题)
- [安全基线](#安全基线)
- [参与贡献](#参与贡献)
- [授权](#授权)

## 概览

### 设计取向

| 维度 | 说明 |
| --- | --- |
| 数据自主 | 文件落在自有磁盘或私有存储桶；配置、分享与审计日志存本地 SQLite。唯一外发例外是启用外部文档预览（ONLYOFFICE / kkFileView / 微软在线预览）时，文件内容会发往该服务。 |
| 部署轻量 | 单进程、零外部服务；一条 `docker compose up` 或 `npm start` 即可运行。 |
| 交付可控 | 分享链接支持提取码、有效期与撤销；单文件可签发免登录、可过期、可撤销的下载链接。 |
| 行为可溯 | 登录时间、结果、IP 归属地与 UA 完整留痕，支持趋势统计与条件筛选。 |

### 能力矩阵

| 模块 | 能力 |
| --- | --- |
| 文件管理 | 网格 / 列表 / 画廊三视图（默认列表，记忆手动切换）；名称 / 时间 / 大小排序；三态全选、搜索态只选可见项；拖拽与整目录上传、剪贴板粘贴；大文件分片续传（默认 3 并发）、冲突策略可选；批量移动 / 复制 / 重命名 / 隐藏 / 删除；全站搜索、目录 ZIP、面包屑与右键菜单；「属性」面板对本地存储的文件显示其磁盘真实路径并可一键复制。 |
| 多存储后端 | 统一 `StorageAdapter` / `StorageRouter` 抽象；本地磁盘与 OSS / COS / KODO / USS 可同时挂载、各走各通道；凭据加密落库、热生效。**云存储上传为浏览器直连对象存储**，服务器只签发票据与确认结果，不占服务器带宽；本地磁盘走服务器中继。 |
| 在线预览 | 图片（灯箱 / 缩放）、文本与代码（高亮）、Markdown、PDF、音视频（HLS / FLV）；Office 支持三种引擎：ONLYOFFICE、kkFileView、微软在线预览，均为只读。 |
| 分享与交付 | `/s/<编号>` 分享链接（2–8 位提取码 + 有效期 + 撤销 + 二维码 + 浏览量）；`/fd/<token>` 免登录下载链接；云存储额外提供 CDN 直链。 |
| 文件收集 | 免登录提交入口 `/c/<编号>`，可设访问码与有效期；提交者只写不读，重名自动改名、永不覆盖。 |
| 安全与审计 | 一次性图形验证码、失败锁定、分接口限流、JWT + 服务端 `httpOnly` 刷新 Cookie、目录加密、隐藏规则、统一 CSP；登录日志含 IP 归属地与 UA。 |
| 站点运营 | 站点设置集中管理上传 / 画廊 / 预览 / 安全 / 分享；保存前预演校验、保存后热生效并经 SSE 推送。 |
| 备份迁移 | `VACUUM INTO` 整库快照，无需停服即可带上未合并 WAL；一份备份含设置、凭据、分享、收集与日志，导入即恢复。 |

### 技术栈

```mermaid
flowchart LR
  B["浏览器<br/>Vue 3 SPA"] -->|HTTPS| N["Nginx<br/>反向代理"]
  N --> A["Express 服务<br/>:5052"]
  A --> DB[("SQLite<br/>config/clouddrive.db")]
  A --> L["本地磁盘<br/>/data"]
  A --> O["阿里云 OSS"]
  A --> C["腾讯云 COS"]
  A --> K["七牛 KODO<br/>REST"]
  A --> U["又拍 USS<br/>REST"]
```

| 层 | 选型 |
| --- | --- |
| 前端 | Vue 3.5、Vite 6；marked + DOMPurify + highlight.js、pdfjs-dist、hls.js / flv.js。 |
| 后端 | Node.js ≥ 22.5、Express 4、内置 `node:sqlite`（无外部数据库）。 |
| 存储 | 自研 `StorageRouter`；OSS / COS 走官方 SDK，KODO / USS 走零依赖 REST 客户端（HMAC-SHA1 签名、精确 `Content-Length` 流式上传）；`archiver` 生成 ZIP 流。 |
| 认证与安全 | jsonwebtoken、bcryptjs、一次性图形验证码（`sharp` 栅格化）、qrcode。 |
| 样式 | 原生 CSS 设计令牌（8 档字号 / 4 档字重 / 亮暗双主题），无 UI 框架、无外部字体。 |

> 界面时间统一走 `web/src/utils/datetime.js`：本地时区、24 小时制、补零到秒（`2026-11-12 21:09:38`）。勿用 `toLocaleString`（分隔符随区域变化）或 `toISOString()` 切日期（东八区凌晨会退一天）。

## 界面预览

截图由 `scripts/shot-readme.mjs` 在隔离实例中生成，与 `public/` 前端产物同源。

| 文件网格 | 文件列表 |
| --- | --- |
| ![文件网格与缩略图](screenshot-files-grid.png) | ![文件列表与排序](screenshot-files-list.png) |
| 在线预览 | 全站搜索 |
| ![图片预览抽屉](screenshot-preview.png) | ![全站搜索面板](screenshot-search.png) |
| 分享记录 | 登录日志 |
| ![分享记录](screenshot-shares.png) | ![登录审计](screenshot-logs.png) |
| 站点设置 | 暗色主题 |
| ![站点设置](screenshot-settings.png) | ![暗色主题列表](screenshot-dark.png) |

手机端：

![移动端文件网格](screenshot-mobile.png)

## 快速开始

### Docker 首次启动

使用预构建镜像只需安装 Docker。若拿到的是离线镜像包，先将它上传到服务器，在文件所在目录执行以下命令。将文件名换成实际包名。已有 `clouddrive:latest` 可跳过导入。

```bash
docker load -i clouddrive-版本-linux-amd64.tar.gz
docker image inspect clouddrive:latest --format '{{.Id}}'
```

首次启动无需准备 `.env` 或 Compose 文件。

```bash
docker run -d \
  --name cloudrive \
  --restart unless-stopped \
  -p 127.0.0.1:5052:5052 \
  clouddrive:latest
```

在宿主机访问 <http://127.0.0.1:5052>。首次登录使用 `admin` / `admin123`，**请先修改默认密码，再开放外部访问**。远程部署可先用 SSH 隧道访问。此命令仅监听宿主机回环地址，同机 Nginx 可将 HTTPS 请求转发至 `http://127.0.0.1:5052`。容器内的 Nginx 需另配容器网络。

镜像为 `/data`（本地网盘文件）和 `/app/config`（数据库、主密钥及备份）声明了匿名卷。**升级时请复用这两个卷**，直接重新执行首次启动命令会创建空卷。

### Docker 更新升级

以下步骤适用于按上面命令部署、在同一台服务器升级的实例。Compose 部署请继续使用原编排文件。

1. 在「站点设置 → 系统管理 → 备份与恢复」点击「立即备份」，下载并妥善保管 `.db`。本地网盘文件需单独备份。升级期间暂停写入。
2. 上传并导入新版镜像，确认加载的标签为 `clouddrive:latest`。记录旧容器的卷名，确认包含 `/data` 和 `/app/config`。

```bash
docker load -i clouddrive-新版本-linux-amd64.tar.gz
docker image inspect clouddrive:latest --format '{{.Id}}'
docker inspect -f '{{range .Mounts}}{{println .Destination .Name}}{{end}}' cloudrive
```

3. 确认 `cloudrive-old` 名称可用，再停服并复用原卷。若之前自行增加了环境变量或网络参数，请在新命令中一并保留。

```bash
docker stop cloudrive && \
docker rename cloudrive cloudrive-old && \
docker run -d \
  --name cloudrive \
  --restart unless-stopped \
  --volumes-from cloudrive-old \
  -p 127.0.0.1:5052:5052 \
  clouddrive:latest
```

4. 等待服务启动，检查卷名与升级前一致，确认健康检查成功，再登录核对文件、分享和站点设置。

```bash
docker inspect -f '{{range .Mounts}}{{println .Destination .Name}}{{end}}' cloudrive
docker logs --tail 50 cloudrive
curl -fsS http://127.0.0.1:5052/health
```

5. 确认新版运行正常后，删除已停止的旧容器，腾出名称供下次升级使用。不要加 `-v`。

```bash
docker rm cloudrive-old
```

**升级失败时**，若旧容器仍在、新容器已创建且数据库兼容旧版，可执行以下命令回退。若新容器未创建，直接执行最后两行。

```bash
docker stop cloudrive && docker rm cloudrive
docker rename cloudrive-old cloudrive
docker start cloudrive
```

两个容器共用数据卷，切换镜像不会撤销数据库变更。若新版做了不兼容的数据库迁移，请先按对应版本说明恢复升级前备份。不要同时运行两个容器。

### 从源码运行的环境要求

- Node.js ≥ 22.5（内置 `node:sqlite`）与 npm；无需数据库、无需 Redis。
- `ali-oss`、`cos-nodejs-sdk-v5`、`sharp` 为可选依赖，缺失时对应功能自动降级。

### Docker Compose 从源码构建

```bash
git clone https://github.com/ewbang/CloudDrive.git
cd CloudDrive
cp .env.example .env      # Windows CMD: copy .env.example .env
# 编辑 .env：首次部署请设置强密码 ADMIN_PASSWORD
docker compose up -d --build
```

访问 <http://localhost:5052>，用 `.env` 中的 `ADMIN_USERNAME` / `ADMIN_PASSWORD` 登录。文件落在 `./clouddrive_data`，配置与密钥落在 `./config`，两者均为持久化卷。

> 首次启动自动生成两个独立的签名密钥并加密存入 SQLite。若已有有效的环境变量密钥，首次初始化会沿用它们。
>
> **小内存主机（≤ 4GB）不要在服务器上 `--build`**：`vite build` 峰值约 1GB，2GB 无 swap 会 OOM。请加载离线镜像后执行 `docker compose up -d --no-build --force-recreate`。

### 本地运行

```bash
cp .env.example .env      # 编辑管理员密码与两个密钥
npm run setup             # 安装前后端依赖
npm run build             # 构建到 dist/，校验后同步到 public/
npm start
```

> `public/`、`dist/`、`data/`、`config/` 的运行期文件不入库，克隆后**必须先 `npm run build`** 才有页面。生产构建是「干净产物」流程：`vite build` → 独立 `dist/` → `scripts/sync-site-assets.mjs` 清理旧 hash、同步产物、生成 `build-manifest.json` 并校验引用；不要用 `vite build --emptyOutDir=false` 交付，否则旧版脚本会随包分发。未建 `.env` 时服务回退默认密码 `admin123` 并打印错误级告警，仅限本机试用。

### Windows 一键脚本

依次双击 `setup.bat`（安装并构建）→ `start.bat`（启动）；调试用 `start-dev.bat`。

### 部署自检

以下 6 项可在「站点设置 → 系统 → 部署状态」逐项自检（接口 `GET /api/config/deployment`，需登录、只读、不下发密钥）：

1. **改掉管理员密码** — `admin123` 已公开，等价于无密码。
2. **保管密钥** — 登录和分享签名密钥已加密入库。手动搬迁运行库时请同时保留主密钥，或使用网页导出的迁移备份。
3. **置于 HTTPS 之后** — 开启 `TRUST_PROXY=true`（Docker 编排已内置）。
4. **限定存储目录** — 不要指向项目根或磁盘根，否则源码、数据库与密钥会变成可下载内容。
5. **保持直链鉴权开启**（默认开启）— 需要外链媒体时再按需关闭。
6. **建立备份机制** — `clouddrive_data/` 与 `config/` 一并备份，WAL 模式下须包含 `-wal`。

## 配置

### 配置层级

| 层级 | 位置 | 生效方式 | 典型内容 |
| --- | --- | --- | --- |
| 网页设置 | `config/clouddrive.db` | 保存即热生效 | 上传、画廊、预览、安全、分享、外观、云存储挂载、重置密码 |
| 环境变量 | `.env` / 进程环境 | **需重启** | 端口、管理员账号、密钥、`DATA_ROOT`、`DB_PATH`、云存储凭据 |
| 引导配置 | `config.yaml` | 保存后热重载（约 250ms） | 挂载点、上传 / 预览 / 安全默认值 |
| 内置默认 | 代码 | — | 兜底值 |

完整变量见 [`.env.example`](../.env.example)。站点设置支持搜索和按页保存。管理员账号在首次启动时写入数据库，后续启动使用库中记录。

### 关键环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `PORT` | `5052` | 监听端口，修改需重启。 |
| `NODE_ENV` | `development` | 生产设 `production`，关闭验证码答案回显。 |
| `ADMIN_USERNAME` / `ADMIN_PASSWORD` | `admin` / `admin123` | 初始化账号。密码保存为加密的 bcrypt 哈希。 |
| `JWT_SECRET` / `SHARE_SECRET` | 首次自动生成 | 初始化后优先使用数据库中的密钥，重启后沿用。 |
| `DATA_ROOT` | `./data`（Docker 为 `/data`） | 本地存储根目录，需重启。 |
| `DB_PATH` | `./config/clouddrive.db` | SQLite 位置，需重启。 |
| `STORAGE_TYPE` | 空（混合挂载） | `local` / `oss` / `cos` / `kodo` / `uss`；整站根挂载只用该后端，凭据不全则回退本地并告警。 |
| `TRUST_PROXY` | `true` | 初始值写入数据库，之后可在「账号与安全」中调整。仅信任回环和内网代理，直连时建议关闭。 |
| `OSS_*` / `COS_*` / `KODO_*` / `USS_*` | 空 | 可选，也可完全由网页设置接管（优先级更高）。 |
| `*_DOMAIN` | 空 | 已绑定的自定义域名；`KODO_DOMAIN` 必填（下载凭证与直链都基于它）。 |
| `ONLYOFFICE_JWT_SECRET` | 空 | Document Server 启用 JWT 时的密钥，须与服务端一致；**不要写进 `config.yaml`**。设置后优先级高于网页里保存的值。不设也可以，直接在「站点设置 → Office 预览」里填写即可，加密入库、保存即生效，不用重建容器。 |
| `IP_GEO` | 未设置 | 设为 `0` 关闭公网 IP 归属地查询。 |

### 本地存储路径

由 `config.yaml` 的 `storage.mounts[0].root` 决定（默认 `./data`，相对项目根），或由 `DATA_ROOT` 覆盖（需重启）：

```yaml
storage:
  mounts:
    - path: "/"
      type: local
      root: "D:/我的网盘"      # 推荐正斜杠；反斜杠须用单引号，双引号会被 YAML 当转义
```

保存后自动重建适配器，无需重启。注意：旧目录文件不会自动迁移；分享记录保存虚拟路径，切换后会指向新目录同名文件；进行中的上传会中断。

### 云存储挂载

在「站点设置」填写：四个云后端各有独立面板，凭据经 AES-256-GCM 加密写入 SQLite、保存即热生效，接口只回传掩码。**四种可同时挂载**，侧边栏各占一个「存储空间」。根路径 `/` 永远属于本地存储——网页填 `/` 会自动顺延到该后端默认子路径。

| 项目 | 阿里云 OSS | 腾讯云 COS | 七牛 KODO | 又拍 USS |
| --- | --- | --- | --- | --- |
| 必填 | AK、SK、Bucket、Endpoint | SecretId、SecretKey、Bucket、Region | AK、SK、空间名、**下载域名** | 服务名、操作员名、操作员密码 |
| 默认挂载点 | `/oss` | `/cos` | `/kodo` | `/uss` |
| 实现 | `ali-oss` SDK | `cos-nodejs-sdk-v5` SDK | 内置 REST：管理凭证 v2 + `mkblk`/`mkfile` | 内置 REST：签名认证 + 断点续传 |
| 额外依赖 | 需 `npm install` | 需 `npm install` | **无** | **无** |
| 目录模型 | 前缀模拟 | 前缀模拟 | 前缀模拟 | 真实目录 |
| 分享直链 | SDK 预签名 | SDK 预签名 | 私有空间签 `e` + `token`；公开空间直链 | 私有服务本站代理；公开服务直链 |
| 默认 CDN 域名 | `<Bucket>.<Endpoint>` | `<Bucket>.cos.<Region>.myqcloud.com` | 配置的下载域名 | `<服务名>.b0.upaiyun.com` |

**KODO** — `下载域名` 必须是该空间绑定的 CDN 加速域名或七牛测试域名，只填主机名；填错会导致预览 / 下载 401。私有空间按 `?e=<到期>&token=<AK>:<签名>` 签临时直链；公开空间勾选「公开空间」后直链无签名。`地域` 决定上传域名（`z0/z1/z2/na0/as0` 等），地域不符时七牛返回 `400 incorrect region` 并给出正确域名，程序自动切换重试并回写。

**USS** — 认证用**操作员密码**（非账号登录密码），签名密钥为该密码的 MD5。操作员权限拆分「可读取 / 可写入 / 可删除」三项，须全部勾选：缺「可写入」上传返回 `401 user need permission`；缺「可读取」无法读取；缺「可删除」DELETE 返回 `40100017`。目录是**真实对象**，`HEAD` 返回 `x-upyun-file-type: folder`，删除须带结尾斜杠且只允许删空目录，故删除顺序为「同步删对象 → 由深到浅删空目录 → 复查」。同一对象连续写删会触发 `42900007` 并发锁，程序按退避重试；「测试连接」会在根路径写入并删除隐藏探测文件 `.clouddrive-probe-*`，逐段验证读写删（三态判定：仅 `40100017` 判权限不足，`5xx` / 超时只提示未验证）。

**COS** — Bucket 须带 APPID 后缀（如 `my-clouddrive-1250000000`），Region 填错报「存储桶不存在」。

**根路径** — 把云端某个文件夹当作挂载点根目录。四个面板均有「根路径」：可点「浏览选择」逐层点入（实时列举，用当前表单凭据、无需先保存），或手写 `photos/2024` 这样的相对路径。写法：不带开头 `/`；`/`、`\`、连续斜杠与首尾空格自动归一化；含 `..` 直接拒绝；留空 = 桶根目录。保存即热生效，列举 / 上传 / 重命名 / 删除 / 搜索 / 直链签名全部限定在其内部，桶内其它文件不可见；切换根路径不移动或删除任何云端文件。

**自定义域名** — 只填主机名（可选端口），不带协议与路径，下载协议由「下载与预览使用 HTTPS」控制。域名须已绑定空间、DNS 生效、证书匹配且**允许写入**——上传 / 删除 / 分片走同一域名，只读 CDN 会「测试通过但上传失败」。该域名同时用于「CDN 直链下载」：填了就用它，否则用厂商默认域名。**浏览器直传不走这个开关**：生产 CSP 的 `connect-src` 只放行 HTTPS，直传地址一律按 `https://` 签发，即使关掉开关也不会退回 HTTP（否则浏览器会以 `violates ... connect-src` 拦掉请求）。也可用 `OSS_*` / `COS_*` / `KODO_*` / `USS_*` 注入凭据或在 `config.yaml` 的 `storage.mounts` 手工声明，网页设置始终优先。

### Office 文档在线预览

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| 启用在线预览 | 关闭 | 关闭后 Word / Excel / PPT 退回「仅下载」；使用公共文档服务须显式勾选同意。 |
| 预览引擎 | `onlyoffice` | `onlyoffice`（自建 Document Server）／`kkfileview`（自建 kkFileView）／`microsoft`（微软在线预览公开服务）。切换后需刷新页面。 |
| Document Server 地址 | `https://office.ewbang.com` | ONLYOFFICE 引擎使用，根地址不带 `/web-apps/.../api.js`。 |
| kkFileView 地址 | 空 | kkFileView 引擎使用，根地址不带 `/onlinePreview`。 |
| 本站对外访问地址 | 留空 | 留空自动取当前请求的协议与 Host。 |
| JWT 密钥 | 空 | Document Server 启用 JWT 时填写，加密入库、保存即生效；`ONLYOFFICE_JWT_SECRET` 存在时以环境变量为准。 |

支持 `docx/doc/odt/rtf`、`xlsx/xls/xlsm/ods`、`pptx/ppt/ppsx/odp`；预览强制 `mode:'view'`、`permissions.edit:false`，回调端点只回 `{ error: 0 }`，不写回原文件。

> **数据流向** — Document Server 通过一次性签名直链（`/dl/<token>`，5 分钟有效）从本站拉取文件，即预览时文件字节会发往该服务。合规敏感场景请自建 Document Server 或关闭此功能。本站若只监听 localhost / 内网，外部服务无法回访，预览必然失败。

## 上传与直传

### 直传机制

云存储挂载上的上传**不经服务器中转**：浏览器向服务器申请票据，拿到预签名 URL（OSS / COS）或上传凭证（KODO / USS），随后直接把字节发给对象存储；服务器只在开头做路径与权限判定、在结尾发一次元数据请求确认或合成对象。大文件按 `upload.chunk_size`（默认 5MB）分片直传，分片 ETag 由浏览器回传，分片数据不落服务器磁盘。本地磁盘无可直连端点，仍走服务器中继。

### CORS 配置

**必须在云厂商控制台为存储桶配置 CORS**，否则浏览器预检被拦。未配置时上传失败并明确提示「跨域（CORS）未配置」，**不会**回落到服务器中转（回落会占带宽，违背直传初衷）。`Origin` 填浏览器地址栏的站点地址：

| 存储 | 配置位置 | Allow Origin | Allow Methods | Allow Headers | Expose Headers |
| --- | --- | --- | --- | --- | --- |
| 阿里云 OSS | Bucket → 权限管理 → 跨域设置 | 站点域名 | `PUT, POST, GET, HEAD` | `Content-Type` | `ETag` |
| 腾讯云 COS | Bucket → 安全管理 → 跨域访问 CORS | 站点域名 | `PUT, POST, GET, HEAD` | `Content-Type` | `ETag` |
| 七牛 KODO | 空间设置 → CORS 规则 | 站点域名 | `PUT, POST, GET, HEAD` | `Authorization, Content-Type` | —（ETag 读响应体） |
| 又拍 USS | 服务 → 功能配置 → 访问控制 → CORS | 站点域名 | `POST, GET, OPTIONS` | `Content-Type` | — |

> OSS / COS 的 `Expose Headers` 必须含 `ETag`，浏览器才能读到每片 ETag 并请求合成；漏配时单文件正常、大文件报「对象存储没有返回分片 ETag」。七牛分片 v2 把 `etag` 放在 JSON 响应体（`{"etag":"...","md5":"..."}`），无需暴露响应头。用自定义 CDN 域名时，OSS / COS 的 CORS 要配在自定义域名对应的源站桶上。

**本地开发别忘了 `http://localhost:5173`**：CORS 按来源精确匹配，正式域名与开发端口需各加一条。验证方法：F12 → Network，找发往对象存储的 `PUT` / `POST`，确认前面有返回 200/204 且含 `Access-Control-Allow-Origin` 的 `OPTIONS` 预检。直传请求不携带本站 `Authorization` 与 Cookie（`SameSite` 与 `withCredentials` 均关闭），避免令牌泄露给第三方域名或被判签名不匹配。

### 完成确认与安全

- **大小复核** — 浏览器报成功后，服务端用 HEAD 读取真实字节数；超过票据声明值或 `max_file_size` 的对象被删除并拒绝入库，审计记录真实大小。
- **原子覆盖** — 覆盖同名文件先写临时 key，确认通过后才由存储服务端原子替换；中途失败原文件不被半成品覆盖。
- **会话续期** — 直传会话按最后活跃时间计算 6 小时空闲，前端每 2 分钟心跳；预签名 1 小时过期时收到 403 会按原 `uploadId` 重签，已传分片不作废。
- **生命周期规则（建议）** — 进程崩溃时内存票据丢失，云端已 init 的分片无法 abort、持续计费。请在四家控制台配置「清理 1 天前未完成的分片上传」（OSS 碎片规则 / COS 未完成分片清理 / 七牛碎片清理 / 又拍未完成上传清理），与自动 abort 互补。

### SSRF 与内网存储

站点设置里的 Endpoint / 自定义域名由服务器发起探测，默认拒绝回环、`169.254.169.254`（云元数据）、`10/8`、`172.16/12`、`192.168/16` 等地址，也不跟随重定向。若使用自建 NAS / MinIO 等内网存储，需先在 `config.yaml` 将 `security.allow_private_endpoints` 设为 `true`（网页设置有同名开关）再填内网地址；回环与云元数据地址即使开启仍拒绝。公网明文 `http` endpoint 同样需要该开关。

## 分享与下载

### 分享链接

`/s/<编号>?pwd=<提取码>`：2–8 位提取码、有效期、二维码、浏览量统计、批量撤销。匿名分享页与提取码校验走 `/api/public/shares/:id`，分享页资源走 `/s/:id`、`/s/:id/raw`、`/s/:id/zip`。

### 免登录下载链接

文件右键「获取下载链接」签发 `/fd/<token>`，对方无需登录或提取码即可下载，强制 `attachment`，支持 HEAD 与 Range，可设 1 小时 / 1 天 / 7 天 / 30 天 / 永久有效、可随时撤销、可看下载次数；「复制下载链接」一步到位。链接只对该文件有效，文件删除或改名后自动失效，且**不受「直链也要求登录」开关与隐藏 / 加密目录策略约束**——按需选较短有效期，发完及时撤销。数据库只存 token 的 SHA-256 哈希，不依赖 `SHARE_SECRET`，重启与恢复备份后仍有效。

### CDN 直链

本地文件只有 `/fd/` 一条下载链接；云存储文件另有「CDN 直链下载」——直接指向对象存储 / CDN，不占服务器带宽。域名优先取设置的自定义域名，否则用厂商默认域名；根路径自动拼入对象 key（网盘 `/oss/a.txt` + 根路径 `ewb-pan` → `https://cdn.example.com/ewb-pan/a.txt`）。公开空间给永久地址；私有空间服务端先做 1 字节匿名读探测，读不到就换成预签名直链（最长 7 天）。分享对话框只做 `/s/` 分享链接，不再混入直链。

> **注意** — CDN 直链绕开本站鉴权、隐藏与加密目录策略，也**无法在本站单独撤销**；要收回请在云端删除 / 移动文件（或等签名过期）。`/fd/` 则可在对话框点「撤销」立即失效。

## 部署与运维

### 端口与健康检查

统一 **5052**（`.env` / `config.yaml` / 内置默认 / Docker 映射一致）。同机反代只需能访问回环地址，无需向公网开放 5052。开发模式前端走 Vite 5173，API 走 5052。`/health` 健康检查，`/ready` 只返回 `{ ready }`（不暴露挂载拓扑）。

### 反向代理

对外服务**用生产模式，不要反代 dev server**：

```bash
npm run build
TRUST_PROXY=true NODE_ENV=production npm start
```

```nginx
map $http_upgrade $connection_upgrade { default upgrade; '' close; }

server {
    listen 443 ssl http2;
    server_name your.domain.com;
    client_max_body_size 0;        # 默认 1m 会让 >1MB 上传直接 413
    proxy_request_buffering off;   # 上传流式转发，不先落盘

    location / {
        proxy_pass http://127.0.0.1:5052;
        proxy_http_version 1.1;
        proxy_set_header Host $host;                  # 不能写 localhost：分享/收集链接用它拼绝对地址
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_connect_timeout 60s;
        proxy_send_timeout 600s;
        proxy_read_timeout 600s;
        proxy_buffering off;                          # 大文件下载不缓冲到磁盘
        proxy_cache off;                              # /api/config/stream 不能被缓存
    }
}
```

- `TRUST_PROXY=true` **必须设置**：Express 才采信 `X-Forwarded-Proto` / `X-Forwarded-For`；否则 HTTPS 下 Cookie 不带 Secure、限流与审计记成 `127.0.0.1`、CORS self-origin 算成 `http://...`。
- 非标准端口（如 `:8443`）用 `proxy_set_header Host $http_host;` 保留端口，否则与浏览器 `Origin` 对不上。
- 配置保存后经 SSE（`/api/config/stream`）推送到所有页面；服务端已发 `X-Accel-Buffering: no` 与 `Cache-Control: no-cache, no-transform`，前置 CDN / 代理须对该路径关缓存与缓冲，否则「保存即生效」有延迟。

### 容器启动兜底

新镜像与编排已自动处理，**无需手工 chown**：

| 机制 | 解决什么 |
| --- | --- |
| `docker-entrypoint.sh` 先以 root 修正 `/app/config`、`/data`、`/app/.uploads` 属主，再用 `gosu` 降权 | 绑定挂载不继承镜像 chown → `unable to open database file` |
| 启动用临时库探测 WAL 并真实写入，不支持则降级 `journal_mode=DELETE` | overlayfs / CIFS / NFS 不支持共享内存映射 → `disk I/O error` |
| 启动检测尺寸非法的 `clouddrive.db-shm`（正常恒为 32768 倍数）并删除 | 异常退出留下的残骸 → 反复 `disk I/O error` |

编排细节：`init: true`（tini 收割僵尸进程）、`stop_grace_period: 15s`、日志轮转（10MB × 3）、`HEALTHCHECK` 每 30s 探 `/health`（start-period 30s）。镜像基于 **Debian slim（glibc）** 兼容老内核（含 3.10），比 Alpine 版大约 150MB。想让目录属主跟随宿主机用户，放开编排里的 `PUID` / `PGID` 注释。

### 升级

```bash
git pull origin main
docker compose up -d --build --force-recreate     # 小内存机先单独 build
```

从旧版（挂载 `./data`）升级：`docker compose down && mv data clouddrive_data && docker compose up -d --build`。旧镜像若仍反复报 `unable to open database file`，见[故障排查](#故障排查)手动修属主。CentOS / RHEL 上 `getenforce` 为 `Enforcing` 时卷配置的 `:Z` 必须保留；同一目录不要同时挂给多个容器（`:Z` 是每容器私有标签）。

### 离线部署

目标机器无外网且装不了 Node 时，用「联网机器构建 → 导出 → 拷入导入」：

```bash
# 导出（联网机器）
scripts/docker-offline-export.sh                       # 构建并导出
scripts/docker-offline-export.sh --skip-build          # 复用已有镜像
scripts/docker-offline-export.sh --platform arm64      # 目标为 ARM

# Windows 上直接用批处理（双击即可，或在 cmd 里带参数）
scripts\docker-offline-export.bat
scripts\docker-offline-export.bat --skip-build
scripts\docker-offline-export.bat --mirror docker.m.daocloud.io   # 拉不到 Docker Hub 时

批处理版不提供 `--platform`：交叉构建要 buildx + qemu，需要时请在 Git Bash / WSL 里用 `.sh` 版。

# 导入（离线机器）
tar -xf clouddrive-1.0.0-amd64-offline.tar
cd clouddrive-1.0.0-amd64-offline
./install.sh
```

产物在 `release/`：整包 `clouddrive-<版本>-<架构>-offline.tar` 含镜像、校验和、`docker-compose.offline.yml`、`.env.example` 与安装脚本，**只拷这一个文件**。`install.sh` 校验 sha256、`docker load` 导入、生成含随机密码与两个独立密钥的 `.env`、启动并轮询 `/health`。手工步骤见 [`docs/OFFLINE-DEPLOY.md`](OFFLINE-DEPLOY.md)。

- **架构必须一致**：`amd64` 镜像在 ARM 上报 `exec format error`，用 `docker image inspect` 核对。
- 镜像自带 Node、依赖、前端产物、`sharp` 二进制与验证码字体，离线机无需 Node / npm。
- 导出禁用 provenance（`--provenance=false --sbom=false`），否则 `docker save` 写成多平台索引，`load` 后多出悬空条目。
- 解压后约 600MB，`docker load` 前留 2GB 空间。升级时 `docker load` 新包 → 改 `.env` 的 `CLOUDRIVE_TAG` → `up -d --force-recreate`，数据目录不动。

## 数据与备份

### 数据布局

| 路径 | 内容 |
| --- | --- |
| `clouddrive_data/`（本地为 `data/`） | 文件本体。 |
| `config/clouddrive.db` | 站点设置、凭据密文、分享与下载链接哈希、登录日志、目录加密哈希、隐藏项。 |
| `config/clouddrive.db-wal` | **WAL 预写日志：最近写入可能全在这里**。 |
| `config/clouddrive.db-shm` | WAL 共享内存索引，随库一起复制。 |
| `config/.settings.key` | AES-256-GCM 加密密钥。 |
| `.uploads/` | 上传临时分片，可随时清理。 |

手动复制运行中的数据库有遗漏 WAL 数据的风险。离线复制运行库时需同时保管原 `.settings.key` 或 `SETTINGS_ENCRYPTION_KEY`。网页下载的新版 `.db` 已包含独立迁移密钥。

### 备份与迁移

进入「站点设置 → 系统管理 → 备份与恢复」，点击 **立即备份**，在数据库旁的 `backups/manual/` 生成可迁移的 `.db` 文件。备份按时间倒序展示，可下载或确认删除。手动备份不会随自动恢复点清理。使用 SQLite 的 `VACUUM INTO` 生成一致快照，包含 WAL 中已经提交的数据。网页下载和恢复 .db 的大小上限为 128 MiB。

**选择备份恢复** 后确认覆盖。服务会检查数据库完整性、表结构和加密凭据，并在替换前创建恢复点（保留最近 8 份）。只导入可信来源的备份。

换机时，在原站点下载新版 `.db`，在新站点登录后选择该文件恢复，再使用原账号重新登录。备份包含管理员账号、登录与分享签名密钥、网页配置、库中保存的云存储凭据、文件夹设置、分享、直链、收集记录及登录日志。**备份含可解密凭据的迁移密钥，请勿外传。** 导入时自动换用目标机器密钥。请用网页导入，不要直接替换运行库。旧版 `.db` 仍依赖原密钥。网盘文件和部署配置（端口、数据路径、仅在环境变量或 YAML 中配置的挂载等）需另行迁移。

### WAL 与手工搬运

WAL 模式下新写入先落 `-wal`，空闲或达阈值才合并回主库。实测刚用不久的实例：主库 **40 KB**、`-wal` 却有 **4 MB**——只拷 `.db` 会丢最近几个月的记录。

```bash
# 方案 A（最稳妥）：停服后整目录复制 .db / -wal / -shm
# 方案 B（在线热备）：交给 SQLite 合并，产出单个自洽文件
sqlite3 config/clouddrive.db ".backup 'backup-$(date +%F).db'"
```

定时备份用 B（不停机），大版本升级前用 A；恢复时几个文件一起放回。DELETE 模式无 `-wal`/`-shm`，只拷 `.db` 即可（启动日志 `journalMode` 字段标明实际模式）。

中断上传会留 `data/xxx.jpeg.1a2b3c4d.part`（`<文件名>.<12位hex>.part`），这类中转文件不出现在列表 / 搜索 / 分享中，正常流程会立即删除。确认无进行中的上传后可清理：

```bash
find data -name '*.part' -type f -mtime +0                    # 先只列出
find data -name '*.part' -type f -mtime +0 -delete            # 确认后删除 24h 前的残留
```

## API 概览

除健康检查、匿名分享页、直链与免登录下载链接外，接口均需 `Authorization: Bearer <accessToken>`；签发 / 撤销下载链接、读取 CDN 直链描述仍需登录。完整定义以 `server/features/*/*.routes.js` 为准。

| 路径 | 用途 |
| --- | --- |
| `GET /health`、`GET /ready` | 健康检查与就绪状态，无需鉴权。 |
| `GET/PUT /api/config/all` | 全量设置读写；保存带 `If-Match: <revision>`，不一致返回 409 `SETTINGS_CONFLICT`。 |
| `GET /api/config/deployment` | 部署状态体检（只读、脱敏）。 |
| `/api/auth/*` | 登录、验证码、刷新、登出、密码、目录加密、登录日志。 |
| `/api/files/*` | 目录列表、stat、增删改移复制、隐藏、原文件、文本、ZIP。 |
| `POST /api/upload/ticket` | 签发直传票据（云返回预签名 URL / 凭证，本地返回 `mode:'relay'`）。 |
| `POST /api/upload/ticket/complete` | 直传完成确认：分片传 ETag 合成对象，单文件 stat 确认并审计。 |
| `/api/upload/*` | 本地中继上传（init / chunk / complete / status）；`DELETE /api/upload/:ticketId` 取消票据。 |
| `/api/search` | 全站搜索与快照失效。 |
| `/api/share/*` | 签名临时直链、二维码、CDN 直链描述、免登录下载链接的签发 / 列表 / 撤销。 |
| `/api/shares`、`/api/collects` | 分享与收集任务的增删改查、筛选、排序、分页。 |
| `/api/public/*` | 匿名分享页 / 收集页读取、提取码 / 访问码校验、文件上传。 |
| `/s/:id`、`/d/*`、`/dl/:token`、`/fd/:token` | 分享页与匿名下载、直链、免登录下载（强制 `attachment`，支持 HEAD / Range）。 |
| `/api/config/oss|cos|kodo|uss` | 四组同形态云存储配置（GET / PUT / POST test / DELETE）。 |
| `/api/office/*` | Office 预览：settings / config（按引擎返回编辑器配置或 iframe 地址）/ test / callback（仅 ONLYOFFICE 使用，匿名回调只回 `{ error: 0 }`）。 |

**限流默认值**（`config.yaml` 的 `security` 可调）：全局 600 / 分钟、上传 2400 / 分钟、上传票据 3000 / 分钟、直链 120 / 分钟、登录 15 / 分钟、验证码 40 / 分钟、匿名收集 40 / 分钟。票据额度按「文件个数」消耗（每个文件申请一张），批量上传时若撞到上限，面板会显示等待秒数而不是静默卡住。

**删除策略**（`security.allow_delete_non_empty_dir`，默认 `true`）：开启时删除文件夹会连同内部文件与子文件夹一起删除，确认框会显示连带数量；关闭后必须先清空才能删除。项目没有回收站，两种模式下的删除都不可恢复。

## 项目结构

```text
clouddrive/
├── server/
│   ├── index.js              启动入口、配置热重载订阅
│   ├── app.js                Express 装配、路由挂载、限流
│   ├── config/               配置装配、schema 白名单、SQLite、凭据加密
│   ├── core/                 日志、错误类型、中间件
│   ├── features/             auth / files / search / share / collect / site / meta / office
│   ├── storage/              StorageRouter 与各存储适配器、REST 客户端
│   └── utils/                虚拟路径、ZIP 流、UA 与 IP 归属解析
├── web/src/                  Vue 3 组件、API 封装、样式
├── public/                   前端构建产物（不入库）
├── scripts/                  冒烟测试与无头浏览器视觉回归脚本
├── docs/                     文档与截图
├── config/                   运行期生成：SQLite、加密密钥（不入库）
├── clouddrive_data/          本地文件（不入库）
├── config.yaml               引导配置与默认值
├── .env.example              环境变量模板
└── Dockerfile / docker-compose.yml / docker-entrypoint.sh
```

## 测试与验证

```bash
npm start          # 终端 A：启动服务
npm run smoke      # 终端 B：端到端冒烟测试
```

脚本按依赖分为三类，**均不需真实云账号、不产生外网流量**，可随时进 CI：

| 类别 | 代表脚本 | 覆盖 |
| --- | --- | --- |
| 纯 Node（mock 服务 + 临时 SQLite） | `check-direct-e2e`、`check-upload-fallback`、`check-upload-size-guard`、`check-upload-session`、`check-chunk-limits`、`check-active-content`、`check-office-consent`、`check-session-hardening`、`check-ssrf-guard`、`check-download-perf`、`test-kodo-uss-rest`、`check-root-path`、`check-uss-form-sign`、`check-qiniu-etag` | 直传字节路径与失败行为、大小 / 会话 / 分片加固、XSS / Office / SSRF、官方签名向量、根路径隔离。 |
| 需本机服务（HTTP） | `check-direct-upload`、`check-oss-region-hint`、`check-view-default`、`check-list-ui`、`check-download-link`、`check-cdn-link`、`check-upload-perf`、`check-docker-deploy` | 票据签发、地域诊断、视图 / 列表 UI、下载链接与 CDN 直链、上传性能、容器部署。 |
| 需本机服务 + Chrome（CDP） | `check-login-ui`、`check-download-link-ui`、`check-settings-deploy`、`check-oss-form-layout`、`check-cos-settings`、`shot-*` | 登录页、下载链接、设置面板与各表单的布局 / 交互 / 明暗主题 / 三视口回归。 |

`smoke.mjs` 覆盖登录、文件操作、搜索、分享、设置等核心链路。验证码答案仅在「非生产 + 本机 `127.0.0.1`」时回显（`CAPTCHA_DEV_REVEAL=0` 可关闭，生产永不回显）。mock 严格按官方行为实现（`stat` 只接受 GET、目录 `HEAD` 返回 folder、删除须带结尾斜杠且仅空目录、异步删除延期、连续写删返回 `42900007`），因此能复现真机故障。`shot-*.mjs` 需本机 Chrome，不属运行时依赖。

## 文档站

本 README 渲染为单页文档站，单一信息源、零外部请求：

- `scripts/build-docs.mjs` 构建 `docs-dist/index.html`；样式、脚本、图标全内联，徽章换成内联标签，截图从 `docs/` 平铺复制，离线 / 内网镜像可直接打开。
- 侧边目录由标题自动生成并随滚动高亮，手机端收成折叠块，支持明暗主题与打印样式。
- `.github/workflows/pages.yml` 在 `README.md`、`docs/**` 或构建脚本变更时自动构建；启用 Pages 后发布到 `https://<用户名>.github.io/CloudDrive/`，未启用则作为 Actions 产物 `docs-site` 供下载。

```bash
npm run docs         # 生成 docs-dist/index.html
npm run docs:check   # 回归：锚点、表格 / 代码块不撑破版面、三视口无横溢、主题、无 JS 异常
```

`docs-dist/` 是构建产物，已在 `.gitignore` 忽略。

## 故障排查

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| 反复 `unable to open database file` | 绑定挂载不继承镜像 chown，非 root 无法建库 | 新镜像已自动修属主；旧镜像手工：`docker run --rm -u 0 --entrypoint sh -v "$PWD/config:/app/config:Z" -v "$PWD/clouddrive_data:/data:Z" <镜像> -c 'chown -R clouddrive:clouddrive /app/config /data'`，再 `up -d --force-recreate`。 |
| `disk I/O error` | 存储不支持 WAL 共享内存映射，或残留畸形 `-shm` | 已自动降级 DELETE 并清理残骸；仍失败检查宿主机存储与 SELinux。 |
| 登录 403「请求来源未被允许」 | 反代改写 Host，或后端未开 `TRUST_PROXY` 致 `req.protocol` 恒为 http | Nginx 用 `$host`；容器内 `TRUST_PROXY=true`；按下表定位。 |
| 502 Bad Gateway | 上游不可达 | 检查容器状态及 Nginx 上游地址，同机反代使用 `127.0.0.1:5052`。 |
| 上传 > 1MB 报 413 | Nginx 默认 `client_max_body_size 1m` | 设为 `0`。 |
| 分享链接域名是 `localhost` | 反代未传真实 Host | `proxy_set_header Host $host`。 |
| 验证码只有底色没有字符 | 运行镜像缺字体，librsvg 只画背景 | 用官方 Dockerfile（含 `fonts-dejavu-core`）。 |
| 改了前端看不到变化 | 生产模式读 `public/` 构建产物 | `npm run build` + 浏览器 Ctrl+F5。 |
| Node 版本过低启动失败 | `node:sqlite` 自 22.5 起可用 | 升级到 ≥ 22.5。 |
| 云存储上传报「跨域（CORS）未配置」 | 桶未配 CORS，浏览器预检被拦 | 按[CORS 配置](#cors-配置)添加规则；不会回落中转。 |
| OSS 报「AccessKey 无效」但密钥正确 | Endpoint 与 Bucket 实际地域不一致，OSS 回 `403 AccessDenied`，与密钥错误响应相似 | 用测试结果里的一键改用修正 Endpoint；填了自定义域名时此问题会被 CNAME 掩盖，域名失效后集中爆发。 |
| KODO 测试连接报 401 / 631 | 密钥错、签名不匹配，或空间名与下载域名不属于同一空间 | 核对 AK / SK 与空间名；下载域名必须是该空间绑定的域名。 |
| KODO 报 `400 incorrect region` | 上传域名与空间地域不匹配 | 选对「地域」或填 `up-zX.qiniup.com`；新版自动提取正确域名重试并回写。 |
| KODO 预览 / 下载报 `download token auth failed` | 下载域名未绑定该空间、协议开关不符，或时钟偏差 > 15 分钟 | 核对域名与协议开关、校准服务器时间。 |
| USS 测试连接报 401 | 操作员密码错、未授权此服务，或权限项不全 | 用**操作员密码**；在「操作员授权」确认服务的可读取 / 可写入 / 可删除三项。 |
| USS 上传报 404 `file or directory not found` | 服务名错，或根路径对应目录不存在 | 核对服务名；先在控制台建好前缀目录。 |
| KODO / USS 显示「离线」 | 必填项缺失 | 看日志「配置缺失」提示补齐；这两个后端无需 SDK。 |

**403 定位**：看日志「CORS 拒绝来源」记录，比对三个字段。

| 字段 | 正常值 | 异常含义 |
| --- | --- | --- |
| `host` | 你的域名（无端口或与地址栏一致） | 变成 `localhost` / `127.0.0.1` → Nginx 改写了 Host |
| `protocol` / `forwardedProto` | `https` / `https` | `protocol` 恒为 `http` → 未开 `TRUST_PROXY` |
| `origin` | 与 `host` 同域 | 确属自有前端时加入「站点设置 → 安全 → 允许的跨域来源」 |

## 常见问题

**启用云存储后本地文件不见了？** 现在云端自动挂到 `/oss`、`/cos`、`/kodo` 或 `/uss`，与本地并存；若仍看不到，检查 `config.yaml` 的 `mounts` 是否把 `/` 配成了云端。本地存储里的 `oss` / `kodo` 等是虚拟挂载点，不落盘，入口统一在侧边栏。

**接七牛 / 又拍云要装 SDK 吗？** 不用。这两个后端是内置 REST 客户端（Node 原生 `http(s)` + `crypto` 签名），`npm install` 不会多装依赖。OSS / COS 仍分别需要 `ali-oss` / `cos-nodejs-sdk-v5`。

**「测试连接」后面的文件夹数量怎么来的？** 只按分隔符列一层，不递归、不读文件内容：`根路径「ewb-pan」下有 16 个文件夹、0 个文件`。四家结构一致，统计上限 1000 项。KODO / USS 的测试连接会写入并删除隐藏探测文件 `.clouddrive-probe-*` 以验证读写删，正常情况不留残留；若密钥无删除权限，面板会提示「删除未通过」，需到控制台手动清理。

**为什么删除 USS 空文件夹会失败？** USS 目录是真实对象，删除须带结尾斜杠且只允许删空目录。程序会先同步删完对象，再由深到浅删空目录并复查；`HEAD` 返回 `x-upyun-file-type: folder` 时即便空目录也能识别。若仍提示「删除未生效」，通常是操作员缺「可删除」或对象被保留策略锁定。

**七牛私有空间的分享直链会一直有效吗？** 不会。签发时带 `e` 与 `token`，默认有效期跟随分享 TTL，过期即 401；设为公开空间并勾选「公开空间」才生成永久直链。USS 私有服务不生成外链，下载始终经本站代理并校验登录态。

**为什么本地文件没有 CDN 直链？** 本地文件只在本机，只有一条经本站转发的 `/fd/` 链接。云存储点「获取下载链接」会多出 CDN 直链（域名规则见[CDN 直链](#cdn-直链)）。CDN 直链绕开本站鉴权、不能像 `/fd/` 那样点一下撤销。

**批量上传到第 50 个左右后面的文件全报「服务器内部错误」，但文件其实已在目录里？** 旧版本把删除临时中转文件（`.part`）的失败当成上传失败；现在清理失败只记警告，不影响上传结果，列表 / 搜索也不再显示 `.part` 残留。若已踩坑，按[数据布局](#数据布局)清理 `.part` 即可。

**忘记管理员密码？** 停服后删库里的密码记录，重启回退到 `.env` 的 `ADMIN_PASSWORD`：

```bash
node -e "const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync('./config/clouddrive.db');db.exec(\"DELETE FROM secrets WHERE key='auth.password'\")"
```

**登录日志会把 IP 发给第三方吗？** 默认只对公网 IP 查询 `ip-api.com`（缓存 12 小时），内网地址本地判定。设置中可关闭归属地解析，或设 `IP_GEO=0` 完全不发外部请求。

**只想发一个文件给没账号的人下载？** 文件右键 →「获取下载链接」→ 选有效期 → 生成并复制 `/fd/<token>`，打开即下载，无需登录 / 提取码，不受「直链也要求登录」开关影响。文件夹请用「分享链接」。

**文件到底存在磁盘的哪里？** 右键文件 →「属性」，本地存储的文件会显示「磁盘位置」并可一键复制；「站点设置 → 部署状态」里也能看到本地存储根目录。若服务跑在容器里，这两处显示的是**容器内路径**（如 `/data/photos/a.jpg`），宿主机上的实际位置由 compose 的 `volumes` 决定，默认映射到部署目录下的 `clouddrive_data`。云端存储（OSS / COS / KODO / USS）没有磁盘路径，只有对象键。

**下载链接会因重启或恢复备份失效吗？** 不会。链接是随机 token，库里只存 SHA-256 哈希，不依赖 `SHARE_SECRET`；只要没到期、没撤销、文件还在就有效。换机器同理：「立即备份」→「下载」→「选择备份恢复」，凭据用新机密钥重新加密，文件本体和引导配置需单独搬。

**为什么分享对话框里没有直链了？** `/d/<路径>` 只是路径编码，无法撤销也无法限速，和可管理的 `/s/` 分享是两套授权模型，放一起容易选错。现在分享对话框只做 `/s/`；要「拿到地址直接下载、不用登录」请用右键的复制 / 获取下载链接。

**Office 预览失败？** 先用「测试连接」确认服务可达，再看三点：

1. **拉不到文件** — 文档服务要从它自己的网络拉取本站的 `/dl/<token>` 短时效直链。本站只监听 localhost / 内网时，必须在「本站对外访问地址」填它可访问的公网地址。加密目录需先在网盘解锁。
2. **引擎选错** — 切换「预览引擎」后需要刷新页面，CSP 的 `frame-src` 是随 HTML 下发的；只改设置不刷新，浏览器仍按旧来源校验。
3. **ONLYOFFICE 报 -20** — 文档服务开了 JWT，但本站没有密钥或两边不一致。最省事的做法是直接在「站点设置 → Office 预览 → JWT 密钥」里粘贴 Document Server 的密钥：加密入库、保存即生效，不用重建容器。若容器里设了 `ONLYOFFICE_JWT_SECRET`，它以环境变量为准，网页会禁止修改并说明原因——要改由网页管理，先移除该环境变量再重启一次。

kkFileView 与微软在线预览走 iframe，若页面空白且控制台是 `Refused to display ... in a frame`，说明对方设置了 `X-Frame-Options`，需在对方服务上允许嵌入。

## 安全基线

部署到公网前逐项确认：

1. **修改默认凭据** — `admin / admin123` 已随仓库公开。
2. **保管密钥** — 登录和分享签名密钥已加密入库。手动搬迁运行库时请同时保留主密钥，或使用网页导出的迁移备份。
3. **置于 HTTPS 之后** — 反代终结 TLS，设置 `TRUST_PROXY=true`。
4. **限定存储目录** — 不要指向项目根或磁盘根。
5. **保持直链鉴权开启** — 匿名直链等同公开目录树。
6. **建立备份机制** — `clouddrive_data/` 与 `config/` 一并备份，含 `-wal`。

### 凭证与链接边界

- 带 `?pwd=` 的分享链接本身即凭证，拿到即可访问；取消分享后立即失效。
- `/fd/<token>` 是单文件匿名读取凭证，拿到即下载，绕过隐藏与加密目录策略；按需选短有效期，发完撤销。永久链接只能靠删除 / 改名文件或手动撤销收回。
- 收集链接允许匿名写入，扩散后任何人都能写文件；建议开访问码、设有效期，收件结束立即暂停并检查提交记录。

- 登录地点解析默认只对公网 IP 调用外部接口，`IP_GEO=0` 可完全关闭。
- 发现安全问题请通过私有渠道反馈，不要提交公开 issue。

### 能力边界

当前为**单管理员模型**：不提供多用户账号、角色权限与存储配额隔离。适合个人、小团队或以统一身份对外提供文件服务的场景；如需多人协作与细粒度授权，需在 `server/features` 之上扩展权限层。

## 参与贡献

欢迎 Issue 与 Pull Request。提交前请：

1. 用 `npm run dev` 本地复现并验证改动。
2. 后端改动跑 `npm run smoke`，界面改动补充或更新 `scripts/` 下的回归脚本。
3. 保持既有风格：ES Modules、Controller / Service / Repository 分层、配置改动同步 `schema.js` 白名单。
4. 不提交 `.env`、`config/*.db`、`config/.settings.key`、`clouddrive_data/` 或任何真实凭据与用户文件。

## 授权

本项目采用 [MIT License](../LICENSE) 开源，Copyright (c) 2026 ewbang。在保留版权声明与许可证文本的前提下，可自由使用、复制、修改，用于个人或商业用途，也可部署为内部系统、对外提供服务、分发乃至出售副本。软件按「原样」提供，不作任何明示或暗示担保。第三方依赖（Vue、Express、pdf.js 等）各自遵循其原有许可证，不在本仓库 MIT 授权范围内。
