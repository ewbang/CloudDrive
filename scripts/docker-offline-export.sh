#!/usr/bin/env bash
# 导出可离线部署的 CloudDrive 镜像包。
#
# 产物目录（默认 release/）：
#   clouddrive-<版本>-<架构>-offline.tar          整包，拷到离线机器解压即可
#   clouddrive-<版本>-<架构>-offline/             解压后的内容
#     ├── clouddrive-<版本>-<架构>.tar.gz          docker save 的镜像（gzip）
#     ├── clouddrive-<版本>-<架构>.tar.gz.sha256   校验和
#     ├── docker-compose.offline.yml              只运行不构建的编排
#     ├── .env.example                            环境变量样例
#     ├── OFFLINE-DEPLOY.md                       离线机上的操作步骤
#     └── install.sh                              一键 load + 生成 .env + 启动
#
# 用法：
#   scripts/docker-offline-export.sh                 构建并导出
#   scripts/docker-offline-export.sh --skip-build    直接用已有镜像导出
#   scripts/docker-offline-export.sh --out /mnt/nas  指定输出目录
#   scripts/docker-offline-export.sh --platform arm64  交叉构建（需 buildx + qemu）
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SKIP_BUILD=0
OUT_DIR="$ROOT/release"
PLATFORM=""

while [ $# -gt 0 ]; do
  case "$1" in
    --skip-build) SKIP_BUILD=1; shift ;;
    --out) OUT_DIR="$2"; shift 2 ;;
    --platform) PLATFORM="$2"; shift 2 ;;
    -h|--help) sed -n '2,24p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "未知参数：$1（用 --help 看用法）" >&2; exit 2 ;;
  esac
done

command -v docker >/dev/null || { echo "未找到 docker 命令" >&2; exit 2; }
docker info >/dev/null 2>&1 || { echo "Docker 守护进程未运行" >&2; exit 2; }

# 版本号直接从 package.json 读，不调 node：Git Bash 下 $ROOT 是 /c/... 形式，
# 交给 node 会变成不存在的路径（Cannot find module '/c/...'）。
VERSION="$(sed -n 's/^ *"version": *"\([^"]*\)".*/\1/p' "$ROOT/package.json" | head -1)"
[ -n "$VERSION" ] || { echo "无法从 package.json 读取版本号" >&2; exit 2; }
IMAGE="clouddrive"
# 镜像标签固定用 latest：离线包也按 latest 命名，与 docker-compose.yml / 离线编排保持一致。
# 版本号仍会写进 MANIFEST，需要区分批次时看那里的 Git 提交号。
TAG="latest"
if [ -n "$PLATFORM" ]; then
  ARCH="${PLATFORM#linux/}"
else
  ARCH="$(docker version --format '{{.Server.Arch}}' 2>/dev/null || echo amd64)"
fi
# Docker 的 Arch 字段是 amd64 / arm64，文件名里保持一致，避免和 uname 的 x86_64 混淆
NAME="clouddrive-${TAG}-${ARCH}"
PKG_DIR="$OUT_DIR/${NAME}-offline"

echo "==> 目标：${IMAGE}:${TAG}（${ARCH}），输出到 ${OUT_DIR}"

if [ "$SKIP_BUILD" = "1" ]; then
  docker image inspect "${IMAGE}:${TAG}" >/dev/null 2>&1 || {
    echo "本地没有 ${IMAGE}:${TAG}，去掉 --skip-build 或先自行构建" >&2; exit 2; }
  echo "==> 跳过构建，使用已有镜像"
else
  # --provenance=false --sbom=false：不写入构建证明子清单。
  # 带 attestation 的镜像 save 出来是多平台索引，离线机 docker load 后会多出
  # 一个 unknown/unknown 的悬空条目，虽然能跑但会让使用者误以为镜像有问题。
  echo "==> 构建镜像（前端 vite build 约需 1GB 内存，小内存机器建议在别处构建好）"
  BUILD_ARGS=(--provenance=false --sbom=false -t "${IMAGE}:${TAG}")
  [ -n "$PLATFORM" ] && BUILD_ARGS+=(--platform "$PLATFORM")
  # 在仓库根目录内用 "." 作构建上下文：Git Bash 的 /c/... 路径直接传给 docker
  # 依赖 MSYS 的自动转换，跨平台不稳定，切到目录里最稳。
  ( cd "$ROOT" && docker build "${BUILD_ARGS[@]}" . )
fi

rm -rf "$PKG_DIR"
mkdir -p "$PKG_DIR"

IMG_TAR="${NAME}.tar.gz"
echo "==> 导出镜像（gzip -6，约 600MB 未压缩，请预留 1GB 以上空间）"
docker save "${IMAGE}:${TAG}" | gzip -6 > "$PKG_DIR/$IMG_TAR"

# 校验和：离线机器上先 verify 再 load，避免 U 盘 / 网盘传输截断导致镜像损坏。
# 输出统一成「hash + 两个空格 + 文件名」：Windows 上的 sha256sum（Git Bash / coreutils）
# 会把二进制模式写成 "hash *file"，该格式 shasum（macOS）不认，会让离线机校验直接报错。
echo "==> 生成校验和"
if command -v sha256sum >/dev/null 2>&1; then
  ( cd "$PKG_DIR" && sha256sum "$IMG_TAR" | sed 's/ \*/  /' > "$IMG_TAR.sha256" )
elif command -v shasum >/dev/null 2>&1; then
  ( cd "$PKG_DIR" && shasum -a 256 "$IMG_TAR" | sed 's/ \*/  /' > "$IMG_TAR.sha256" )
else
  ( cd "$PKG_DIR" && node -e "
    const { createHash } = require('node:crypto'); const fs = require('node:fs');
    const h = createHash('sha256'); const s = fs.createReadStream(process.argv[1]);
    s.on('data', d => h.update(d)); s.on('end', () => {
      fs.writeFileSync(process.argv[1] + '.sha256', h.digest('hex') + '  ' + require('node:path').basename(process.argv[1]) + '\n')
    })
  " "$IMG_TAR" )
fi

echo "==> 收集部署物料"
cp "$ROOT/docker-compose.offline.yml" "$PKG_DIR/"
cp "$ROOT/.env.example" "$PKG_DIR/"
cp "$ROOT/docs/OFFLINE-DEPLOY.md" "$PKG_DIR/"
cp "$ROOT/scripts/offline-install.sh" "$PKG_DIR/install.sh"
chmod +x "$PKG_DIR/install.sh"

# 把镜像版本与架构写进物料，离线机上不用再猜该填什么 tag
cat > "$PKG_DIR/MANIFEST.txt" <<EOF
CloudDrive 离线部署包
镜像：${IMAGE}:${TAG}
架构：linux/${ARCH}
构建时间：$(date -u '+%Y-%m-%d %H:%M:%S UTC')
镜像大小（压缩后）：$(du -h "$PKG_DIR/$IMG_TAR" | cut -f1)
Git 提交：$( cd "$ROOT" && git rev-parse --short HEAD 2>/dev/null || echo '未记录' )

导入：
  ./install.sh
  或手动 docker load -i ${IMG_TAR}
EOF

echo "==> 打包为单个归档"
( cd "$OUT_DIR" && tar -cf "${NAME}-offline.tar" "${NAME}-offline" )

echo
echo "完成："
echo "  目录：$PKG_DIR"
echo "  归档：$OUT_DIR/${NAME}-offline.tar（$(du -h "$OUT_DIR/${NAME}-offline.tar" | cut -f1)）"
echo
echo "拷到离线机器后："
echo "  tar -xf ${NAME}-offline.tar && cd ${NAME}-offline && ./install.sh"
