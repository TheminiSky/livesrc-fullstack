#!/bin/sh
# 容器以 root 启动：自动修正挂载数据目录属主，再降权到 node 运行服务。
# 这样 docker run -v /opt/livesrc/data:/data 无需宿主机手动 chown。
set -e
if [ "$(id -u)" = "0" ]; then
  chown -R node:node /data 2>/dev/null || true
  exec su-exec node "$@"
fi
exec "$@"
