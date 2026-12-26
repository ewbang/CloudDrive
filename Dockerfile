# ---------- Stage 1: 构建前端 ----------
# 构建阶段只在打包时运行，不接触宿主机内核，用 Alpine 减小拉取体积即可。
FROM node:22-alpine AS web-builder
ARG NPM_CONFIG_REPLACE_REGISTRY_HOST
WORKDIR /app
# 连 lock 一起拷入并用 npm ci：保证 Linux 上装到的依赖版本与开发机一致，
# 避免 npm install 按 semver 重新解析出未验证的新版本导致构建/运行期行为漂移。
COPY web/package.json web/package-lock.json ./web/
RUN cd web && npm ci --no-audit --no-fund
COPY web/ ./web/
# 只复制前端构建依赖的资源同步脚本，避免测试脚本变动导致缓存失效。
COPY scripts/copy-pdfjs-assets.mjs scripts/sync-site-assets.mjs ./scripts/
RUN cd web && npm run build

# ---------- Stage 2: 运行时 ----------
# 运行时镜像刻意用 Debian slim（glibc）而不是 Alpine（musl），为的是跨发行版兼容：
# • SQLite 的 WAL 共享内存（mmap MAP_SHARED）与 fcntl 锁在 glibc 上与主流发行版行为一致；
#   musl 在 CentOS 7 这类 3.10 老内核宿主机上实测出现过打开 WAL 报 "disk I/O error"；
# • Debian 用户态对 x86_64 内核的最低要求是 3.2，覆盖 CentOS 7 / 8、Ubuntu、Debian、
#   RHEL、Rocky、Alma、openSUSE、Arch 等全部在用发行版的 Docker 宿主机。
# 代价是镜像比 Alpine 版大约 150MB（未压缩），换来的是部署兼容性。
FROM node:22-slim AS runtime
ARG NPM_CONFIG_REPLACE_REGISTRY_HOST
WORKDIR /app
ENV NODE_ENV=production \
    PORT=5052 \
    TZ=Asia/Shanghai \
    DATA_ROOT=/data \
    CONFIG_PATH=/app/config.yaml \
    DB_PATH=/app/config/clouddrive.db \
    METADATA_PATH=/app/config/metadata.json

# gosu：入口脚本以 root 修正挂载目录属主后降权到 clouddrive（业务进程仍非 root）。
# tzdata：默认 UTC，日志与文件时间会与中国本地差 8 小时，排障时极易误判时间线。
# ca-certificates：云存储 SDK 走 HTTPS 必需（node 官方镜像已带，显式声明防裁剪）。
# fontconfig + fonts-dejavu-core：登录图形验证码由 sharp 把 SVG 栅格化，slim 基础镜像
#   不带任何字体，librsvg 会因缺少 fontconfig 配置与字形而只画出背景（文字丢失/豆腐块），
#   表现为「验证码图片一片空白」。字体缺失只影响位图，不影响业务逻辑，所以极易被漏掉。
RUN apt-get update \
 && apt-get install -y --no-install-recommends gosu tzdata ca-certificates \
      fontconfig fonts-dejavu-core \
 && rm -rf /var/lib/apt/lists/*

# 先建用户、只对空目录 chown。
# 若等文件都拷完再 chown -R /app，overlayfs 会把 node_modules 与 public 整份复制到新层，
# 实测白占 95MB——同一份数据在镜像里存了两遍。
RUN groupadd --system clouddrive \
 && useradd --system --gid clouddrive --home-dir /app --shell /usr/sbin/nologin clouddrive \
 && mkdir -p /data /app/config /app/.uploads \
 && chown clouddrive:clouddrive /app /data /app/config /app/.uploads

COPY --chown=clouddrive:clouddrive package.json package-lock.json ./

# 以 clouddrive 身份安装：node_modules 直接落成目标属主，省掉后续 chown。
# 顺手删掉 musl 版 sharp 二进制——运行镜像是 glibc（Debian slim），@img 下那两份
# linuxmusl 永远用不到，纯占 16MB。
USER clouddrive
ENV npm_config_cache=/tmp/.npm
RUN npm ci --omit=dev --no-audit --no-fund \
 && rm -rf node_modules/@img/sharp-libvips-linuxmusl-x64 node_modules/@img/sharp-linuxmusl-x64 \
 && npm cache clean --force && rm -rf /tmp/.npm
USER root

COPY --chown=clouddrive:clouddrive server/ ./server/
COPY --chown=clouddrive:clouddrive config.yaml ./config.yaml
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
COPY --from=web-builder --chown=clouddrive:clouddrive /app/public ./public

# 运行时只跑 node server/index.js，用不到 npm / npx / corepack，删掉省约 18MB。
# 仓库在 Windows 上检出时 .sh 可能带 CRLF，直接执行会报 "bad interpreter"，构建时统一转 LF。
RUN sed -i 's/\r$//' /usr/local/bin/docker-entrypoint.sh \
 && chmod +x /usr/local/bin/docker-entrypoint.sh \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
 && rm -f /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack

# 入口需要 root 才能修正绑定挂载的属主；随后由 gosu 降权，业务进程以 clouddrive 运行。
# 想强制整容器非 root（不要自动修属主）时：docker run --user 100:101 或 compose 里 user: "100:101"。
USER root
EXPOSE 5052
VOLUME ["/data", "/app/config"]
STOPSIGNAL SIGTERM

# start-period 放宽到 30s：首次启动要建库、迁移旧配置并初始化存储挂载，
# 10s 在慢磁盘上会把健康实例误判为 unhealthy。
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||5052)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["docker-entrypoint.sh"]
CMD ["node", "server/index.js"]
