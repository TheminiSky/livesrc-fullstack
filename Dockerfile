# 直播源归集 · 标准版（ARM64 / 通用多架构）
# 零 npm 依赖，仅需 Node >= 22.5（内置 node:sqlite）；不含 ffmpeg
FROM node:22-alpine

LABEL org.opencontainers.image.title="直播源归集 · 标准版" \
      org.opencontainers.image.description="标准版：V8 堆 160MB / SQLite 缓存 2MB / 探测并发 3 / EPG 上限 8MB" \
      org.opencontainers.image.variant="standard"

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=8787 \
    DB_PATH=/data/livesrc.db \
    AUTO_FETCH=true \
    FETCH_ON_START=true \
    STREAM_TRANSCODE_ENABLED=false \
    NODE_OPTIONS=--max-old-space-size=160 \
    SQLITE_CACHE_KB=2048 \
    PROBE_CONCURRENCY=3 \
    EPG_MAX_BYTES=8388608 \
    EPG_CACHE_SLOTS=5 \
    MAX_IMPORT_BYTES=2097152 \
    TRUSTED_LOCAL_IPS=172.17.0.1 \
    TZ=Asia/Shanghai

RUN apk add --no-cache tzdata su-exec && mkdir -p /data

WORKDIR /app
COPY package.json ./
COPY server ./server
COPY public ./public
COPY docker/entrypoint.sh /entrypoint.sh

RUN chmod 755 /entrypoint.sh && chown -R node:node /app /data

VOLUME ["/data"]
EXPOSE 8787

HEALTHCHECK --interval=60s --timeout=5s --start-period=30s --retries=3 \
    CMD wget -q -O /dev/null "http://127.0.0.1:${PORT}/api/health" || exit 1

ENTRYPOINT ["/entrypoint.sh"]
CMD ["node", "--experimental-sqlite", "server/index.js"]
