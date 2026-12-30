#!/bin/sh
# 构建 ARM64 Docker 镜像并导出为可传入路由器的离线 tar 包
set -e
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
PROFILE="${PROFILE:-standard}"   # standard | lowmem
DOCKERFILE="Dockerfile"; [ "$PROFILE" = "lowmem" ] && DOCKERFILE="Dockerfile.lowmem"
IMAGE="${IMAGE:-livesrc-fullstack:${PROFILE}-arm64}"
OUT="${OUT:-deploy/livesrc-arm64-${PROFILE}-docker.tar}"

echo "==> 构建 ARM64 镜像：$IMAGE（$DOCKERFILE）"
docker build --platform linux/arm64 -f "$DOCKERFILE" -t "$IMAGE" .

echo "==> 导出离线镜像：$OUT"
docker save -o "$OUT" "$IMAGE"
ls -lh "$OUT"

cat <<'EOF'

传入路由器后执行：
  docker load -i "livesrc-arm64-${PROFILE}-docker.tar"
  docker run -d --name livesrc --restart unless-stopped \
    -p 8787:8787 -v /opt/livesrc/data:/data \
    "livesrc-fullstack:${PROFILE}-arm64"
访问 http://<路由器IP>:8787
EOF
