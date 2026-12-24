#!/bin/sh
# 离线机器上的一键安装：校验镜像包 → 导入 → 生成 .env → 启动 → 等健康检查。
#
# 与 export 脚本配套，放在离线包根目录，由 docker-offline-export.sh 复制为 install.sh。
# 只依赖 docker、docker compose 和 POSIX shell；不需要 node、npm 或外网。
set -eu

cd "$(dirname "$0")"

say() { printf '%s\n' "$*"; }
die() { printf '错误：%s\n' "$*" >&2; exit 1; }

command -v docker >/dev/null 2>&1 || die "未找到 docker 命令，请先安装 Docker Engine 或 Docker Desktop"
docker info >/dev/null 2>&1 || die "Docker 守护进程未运行（Linux 上试试 sudo systemctl start docker；权限不足就把当前用户加入 docker 组）"

# docker compose（v2 插件）与 docker-compose（v1 独立二进制）都接受，优先用 v2
if docker compose version >/dev/null 2>&1; then
  COMPOSE="docker compose"
elif command -v docker-compose >/dev/null 2>&1; then
  COMPOSE="docker-compose"
else
  die "未找到 docker compose 插件，也未找到 docker-compose 命令"
fi

# 镜像 tar.gz 与脚本同级；外层还有一层 .tar 归档，解压后进目录执行本脚本即可
IMG_TAR="$(ls clouddrive-*.tar.gz 2>/dev/null | head -1 || true)"
[ -n "$IMG_TAR" ] || die "当前目录找不到 clouddrive-*.tar.gz，请在离线包目录内执行"

say "==> 校验镜像完整性：$IMG_TAR"
if [ -f "$IMG_TAR.sha256" ]; then
  if command -v sha256sum >/dev/null 2>&1; then
    ( cd "$(dirname "$IMG_TAR")" && sha256sum -c "$(basename "$IMG_TAR").sha256" ) || die "校验失败，文件可能在传输中损坏，请重新拷贝"
  elif command -v shasum >/dev/null 2>&1; then
    ( cd "$(dirname "$IMG_TAR")" && shasum -a 256 -c "$(basename "$IMG_TAR").sha256" ) || die "校验失败，文件可能在传输中损坏，请重新拷贝"
  else
    say "    没有 sha256sum / shasum，跳过校验（建议手工比对 .sha256 文件）"
  fi
else
  say "    没有找到 .sha256，跳过校验"
fi

say "==> 导入镜像（600MB 左右，首次约 10~60 秒）"
docker load -i "$IMG_TAR"

TAG="$(sed -n 's/^镜像：clouddrive:\(.*\)$/\1/p' MANIFEST.txt 2>/dev/null | head -1)"
[ -n "$TAG" ] || TAG="$(docker images --format '{{.Repository}}:{{.Tag}}' | grep '^clouddrive:' | grep -v ':latest$' | head -1 | cut -d: -f2)"
[ -n "$TAG" ] || die "导入后没找到 clouddrive 镜像，请检查上面的 docker load 输出"
say "    镜像 clouddrive:$TAG 已就绪"

# 密钥用 hex 而不是 base64：hex 不含 + / =，写进 .env 不需要转义，也不会被
# docker compose 的变量解析吃掉字符。
gen_hex() {
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -hex "${1:-32}"
  elif [ -r /dev/urandom ]; then
    head -c "${1:-32}" /dev/urandom | od -An -tx1 | tr -d ' \n'
  else
    die "没有 openssl 也没有 /dev/urandom，无法生成随机密钥"
  fi
}

if [ -f .env ]; then
  say "==> 检测到已有 .env，保留现有配置（不覆盖密码与密钥）"
else
  say "==> 生成 .env（随机密码与两个独立密钥）"
  [ -f .env.example ] || die "缺少 .env.example"
  PASS="$(gen_hex 12)"
  JWT="$(gen_hex 32)"
  SHARE="$(gen_hex 32)"
  sed \
    -e "s|^ADMIN_PASSWORD=.*|ADMIN_PASSWORD=${PASS}|" \
    -e "s|^JWT_SECRET=.*|JWT_SECRET=${JWT}|" \
    -e "s|^SHARE_SECRET=.*|SHARE_SECRET=${SHARE}|" \
    .env.example > .env
  # 离线包默认按反代部署准备；纯内网直连可改成 false
  printf '\n# ---------------- 首次登录凭据（登录后请到网页改掉）----------------\n# 用户名：admin\n# 密码：%s\n' "$PASS" >> .env
fi

# 无论首次安装还是升级，都把编排用的镜像标签对齐到本次导入的镜像。
# 升级时旧 .env 里往往还写着上一版的标签（如 1.0.0），而新包只带 latest，
# 不同步就会出现「镜像拉不到、容器起不来」。用临时文件改写，避开 sed -i 的平台差异。
if grep -q '^CLOUDRIVE_TAG=' .env; then
  _env_new="$(mktemp)"
  sed "s|^CLOUDRIVE_TAG=.*|CLOUDRIVE_TAG=${TAG}|" .env > "$_env_new" \
    && cat "$_env_new" > .env \
    && rm -f "$_env_new"
else
  printf '\n# 离线包镜像标签（install.sh 自动写入）\nCLOUDRIVE_TAG=%s\n' "$TAG" >> .env
fi
say "    镜像标签：clouddrive:${TAG}"

say "==> 启动容器"
$COMPOSE -f docker-compose.offline.yml up -d

PORT="$(sed -n 's/^CLOUDRIVE_PORT=\([0-9]*\)$/\1/p' .env 2>/dev/null | head -1)"
[ -n "$PORT" ] || PORT=5052

say "==> 等待健康检查"
i=0
while [ "$i" -lt 60 ]; do
  if curl -fsS "http://127.0.0.1:${PORT}/health" >/dev/null 2>&1; then
    say "    服务已就绪"
    break
  fi
  i=$((i + 1))
  sleep 1
done
[ "$i" -lt 60 ] || {
  say ""
  say "服务 60 秒内未通过健康检查，最近的容器日志："
  docker logs --tail 40 clouddrive || true
  die "启动失败"
}

PASS_LINE="$(sed -n 's/^# 密码：\(.*\)$/\1/p' .env 2>/dev/null | tail -1)"

cat <<EOF

============================================================
 CloudDrive 已启动
 地址：http://127.0.0.1:${PORT}（局域网用本机 IP 访问）
 用户：admin
 密码：${PASS_LINE:-见 .env 的 ADMIN_PASSWORD}
 数据：$(pwd)/clouddrive_data
 配置：$(pwd)/config

 常用命令：
   $COMPOSE -f docker-compose.offline.yml ps
   $COMPOSE -f docker-compose.offline.yml logs -f
   $COMPOSE -f docker-compose.offline.yml down
============================================================
EOF
