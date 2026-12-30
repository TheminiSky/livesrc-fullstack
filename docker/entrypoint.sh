#!/bin/sh
# 容器以 root 启动：
# 1) 宿主机 DNS 为回环地址时，Docker 会自动填入 8.8.8.8/8.8.4.4；
#    仅检测到这两个地址时替换为「局域网网关优先 + 国内 DNS 兜底」，用户自定义 --dns 不受影响。
# 2) 自动修正挂载数据目录属主，使 docker run -v ... 无需宿主机手动 chown。
# 3) 降权到 node 运行服务。
set -e
if [ "$(id -u)" = "0" ]; then
  RESOLV=/etc/resolv.conf
  if [ -f "$RESOLV" ] && grep -qE '^nameserver[[:space:]]+8\.8\.(8\.8|4\.4)([[:space:]]|$)' "$RESOLV" 2>/dev/null; then
    { grep -vE '^nameserver[[:space:]]+8\.8\.(8\.8|4\.4)([[:space:]]|$)' "$RESOLV" 2>/dev/null; printf 'nameserver 192.168.0.1\nnameserver 192.168.1.1\nnameserver 223.5.5.5\nnameserver 119.29.29.29\n'; } > /tmp/ls-resolv.conf 2>/dev/null && cat /tmp/ls-resolv.conf > "$RESOLV" 2>/dev/null || true
    rm -f /tmp/ls-resolv.conf
  fi
  chown -R node:node /data 2>/dev/null || true
  exec su-exec node "$@"
fi
exec "$@"
