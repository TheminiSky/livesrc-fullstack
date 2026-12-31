# 直播源归集

Node 22 + SQLite 的直播源管理工具：服务端自动归集、持久化、在线播放、分组订阅。零第三方依赖，无需 `npm install`。

## 部署（Docker，amd64 / arm64，公开免登录）

| 版本 | 镜像标签（Docker Hub / GHCR 同步） | 默认内存参数 | 启动 |
|---|---|---|---|
| 标准版 | `theminisky/livesrc-fullstack:latest`（等同 `:standard`） | V8 堆 160MB / SQLite 缓存 2MB / 探测并发 3 / EPG 8MB | `docker compose up -d` |
| 低内存版 | `theminisky/livesrc-fullstack:lowmem` | V8 堆 96MB / SQLite 缓存 512KB / 探测并发 2 / 画质探测 8 条并发 2、SPS 512KB / EPG 来源优先最多常驻 1 个 / 启动不归集（容器限 180MB）；无线路测速、定时检测（仅手动检测） | `docker compose -f docker-compose.lowmem.yml up -d` |

不用 compose 文件时：

```bash
# 标准版
docker run -d --name livesrc --restart unless-stopped -p 8787:8787 -v /opt/livesrc/data:/data theminisky/livesrc-fullstack:latest

# 低内存版
docker run -d --name livesrc --restart unless-stopped -m 180m -p 8787:8787 -v /opt/livesrc/data:/data theminisky/livesrc-fullstack:lowmem
```

打开 `http://<主机IP>:8787`。容器启动时会自动把 Docker 默认填入的 `8.8.8.8/8.8.4.4` 替换为「局域网网关优先（`192.168.0.1`/`192.168.1.1`）+ 国内 DNS 兜底（`223.5.5.5`/`119.29.29.29`）」（自定义 `--dns` 不受影响），并自动修正 `/data` 目录属主，无需额外参数。组播转单播把 `ports` 换成 `network_mode: host`；离线设备可用 `sh deploy/build-docker.sh` 导出 ARM64 镜像 tar。

**本机运行（需 Node ≥ 22.5）**：`npm start`（Windows 可双击 `启动.vbs` 无黑窗，或 `启动.bat`）。

## 功能

- **自动归集**：定时抓取已启用来源，去重入库；支持 m3u / txt / json 与混杂文本手动导入
- **在线播放**：内嵌 hls.js，同源流代理绕过 Referer 防盗链；有 ffmpeg 时可将 H.265 转 H.264；支持 PotPlayer 打开
- **频道管理**：搜索筛选、可用性/定时检测、画质探测、线路测速、来源健康度、重复频道合并、EPG 节目单
- **分组订阅**：按频道或具体地址建分组，生成 m3u / txt 订阅地址与二维码；令牌可撤销、限次、设过期
- **访问控制**：管理口令（scrypt）、只读分享令牌、SQLite 备份与恢复、组播转单播

## 配置与数据

- 默认端口 `8787`；数据全部在 `/data`（Docker）或 `data/`（本机），含数据库、设置与会话，**升级前请备份**；Docker 启动时会自动把挂载目录属主修正为 `node`，无需手动 `chown`
- 环境变量见 `.env.example`（`NODE_OPTIONS` / `SQLITE_CACHE_KB` / `EPG_MAX_BYTES` / `PROBE_CONCURRENCY` / `PROXY_URL` 等），优先级高于网页设置
- 网页「设置」可改端口、代理、EPG、定时检测、访问控制与关闭服务；低内存版移除线路测速与定时检测（仅保留手动检测），EPG 内存最多常驻 1 个（来源与全局共用）
- EPG 与台标：优先用来源自带 `x-tvg-url` 或来源里手动指定的 EPG（手动指定不被归集覆盖），未命中回退全局兜底 EPG；来源 `tvg-logo` 优先，缺失时用 EPG `<icon>` 兜底
- 分组订阅自带 EPG 与台标：分组 M3U（`/sub/<token>?format=m3u`）头部自动写入 `x-tvg-url` 指向 `/epg/<token>.xml`，并输出真实 `tvg-id` 与 `tvg-logo`；`/epg/<token>.xml` 按该分组频道的「来源 EPG 优先、全局兜底」聚合今日起 48 小时节目（XMLTV）

## 对外访问

挂反代或公网暴露前，务必在「设置 → 访问控制」启用管理口令；`/api/stream`、`/api/multicast` 建议在反代层限流或仅限内网。订阅地址 `/sub/<token>` 自带凭证，不受口令影响。Docker 部署时首次设置口令允许从宿主机本机地址发起（默认信任网桥网关 `172.17.0.1`，可用 `TRUSTED_LOCAL_IPS` 调整），公网首次设置会提示需本机操作。

## 其他

- 不预置任何来源，需自行添加；来源内容合法性由使用者负责
- API 见 `server/index.js`；测试 `npm run smoke` / `npm run e2e`；OpenWrt 原生 ipk 见 `deploy/build-ipk.sh`
