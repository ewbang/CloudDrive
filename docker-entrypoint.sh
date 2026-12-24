#!/bin/sh
# CloudDrive 容器入口：修正绑定挂载属主，再降权启动服务。
#
# 为什么需要它：镜像构建期的 chown 只对镜像层生效。宿主机用绑定挂载
# （./clouddrive_data、./config）把目录盖过来后，属主来自宿主机（常见 root:root 0755），
# 容器内非 root 用户无法创建 clouddrive.db 及其 -wal/-shm，启动直接报
# "unable to open database file"。入口先以 root 修属主，再用 gosu 降权，
# 业务进程本身仍然不是 root。
#
# 兼容性说明：
# • 以 docker run --user / compose user: 指定非 root 用户启动时，没有权限改属主，
#   脚本直接放行原命令（此时须自行保证挂载目录可写）；
# • 可选 PUID / PGID 环境变量：把数据目录属主改成指定的数字 UID/GID，
#   方便宿主机上某个普通用户直接读写这些文件；不设置时用镜像内 clouddrive 用户。
set -e

# 非 root 启动：无从 chown，按调用方意愿直接执行。
if [ "$(id -u)" != "0" ]; then
  exec "$@"
fi

if [ -n "$PUID" ] && [ "$PUID" != "0" ] && [ "$PUID" -eq "$PUID" ] 2>/dev/null; then
  TARGET_UID="$PUID"
  TARGET_GID="${PGID:-$PUID}"
  TARGET_USER="$TARGET_UID:$TARGET_GID"   # gosu 支持数字 user:group，无需宿主侧建同名用户
else
  RUN_USER="${RUN_USER:-clouddrive}"
  TARGET_UID=$(id -u "$RUN_USER")
  TARGET_GID=$(id -g "$RUN_USER")
  TARGET_USER="$RUN_USER"
fi

for dir in /app/config /data /app/.uploads; do
  mkdir -p "$dir" 2>/dev/null || true
  # 属主已一致就跳过递归：/data 可能有几十万个文件，每次启动递归 chown 会明显拖慢冷启动。
  if [ "$(stat -c '%u:%g' "$dir" 2>/dev/null)" != "$TARGET_UID:$TARGET_GID" ]; then
    chown -R "$TARGET_UID:$TARGET_GID" "$dir" 2>/dev/null || true
  fi
  # 只修目录本身，保证 SQLite 能在其中新建 -wal/-shm；不递归 chmod 用户文件。
  chmod u+rwX "$dir" 2>/dev/null || true
done

exec gosu "$TARGET_USER" "$@"
