#!/bin/sh
# 生成 OpenWrt 原生 ipk 包（ARM64，仅 Node 服务，不含用户数据与测试文件）
# 用法：sh deploy/build-ipk.sh [架构，默认 aarch64_generic]
# 架构可在路由器执行 `opkg print-architecture` 查看
set -e
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ARCH="${1:-aarch64_generic}"
OUT="${ROOT}/deploy/livesrc_1.0.0-1_${ARCH}.ipk"
PY="$(command -v python3 || command -v python)"

"$PY" - "$ROOT" "$ARCH" "$OUT" <<'PY'
import io, os, sys, tarfile

root, arch, out = sys.argv[1], sys.argv[2], sys.argv[3]

def make_targz(entries):
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode='w:gz') as tf:
        for arcname, src, mode in entries:
            if os.path.isdir(src):
                for dirpath, dirnames, filenames in os.walk(src):
                    rel = os.path.relpath(dirpath, src)
                    base = arcname if rel == '.' else arcname + '/' + rel.replace('\\', '/')
                    if base != arcname:
                        ti = tarfile.TarInfo(base)
                        ti.type = tarfile.DIRTYPE
                        ti.mode = 0o755
                        tf.addfile(ti)
                    for fn in sorted(filenames):
                        fp = os.path.join(dirpath, fn)
                        ti = tarfile.TarInfo(base + '/' + fn)
                        ti.size = os.path.getsize(fp)
                        ti.mode = 0o644
                        with open(fp, 'rb') as f:
                            tf.addfile(ti, f)
            else:
                ti = tarfile.TarInfo(arcname)
                ti.size = os.path.getsize(src)
                ti.mode = mode
                ti.mtime = 0
                with open(src, 'rb') as f:
                    tf.addfile(ti, f)
    return buf.getvalue()

control = (
    'Package: livesrc\n'
    'Version: 1.0.0-1\n'
    'Depends: nodejs (>= 22.5)\n'
    'Architecture: ' + arch + '\n'
    'Maintainer: PCXX AI Expert\n'
    'Section: net\n'
    'Priority: optional\n'
    'Description: Live source aggregator (EPG, grouping, subscriptions)\n'
    ' Node.js >= 22.5 is required (--experimental-sqlite / node:sqlite).\n'
)
postinst = '#!/bin/sh\nmkdir -p /opt/livesrc/data\nchmod 755 /opt/livesrc/bin/livesrc /etc/init.d/livesrc\nexit 0\n'
prerm = '#!/bin/sh\n/etc/init.d/livesrc stop >/dev/null 2>&1 || true\nexit 0\n'

def make_control_targz():
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode='w:gz') as tf:
        for name, text, mode in [('./control', control, 0o644), ('./postinst', postinst, 0o755), ('./prerm', prerm, 0o755)]:
            data = text.encode('utf-8')
            ti = tarfile.TarInfo(name)
            ti.size = len(data)
            ti.mode = mode
            ti.mtime = 0
            tf.addfile(ti, io.BytesIO(data))
    return buf.getvalue()
control_tar = make_control_targz()

data_tar = make_targz([
    ('./opt/livesrc/package.json', os.path.join(root, 'package.json'), 0o644),
    ('./opt/livesrc/server', os.path.join(root, 'server'), 0o755),
    ('./opt/livesrc/public', os.path.join(root, 'public'), 0o755),
    ('./opt/livesrc/bin/livesrc', os.path.join(root, 'deploy', 'openwrt', 'files', 'opt', 'livesrc', 'bin', 'livesrc'), 0o755),
    ('./etc/init.d/livesrc', os.path.join(root, 'deploy', 'openwrt', 'files', 'etc', 'init.d', 'livesrc'), 0o755),
    ('./etc/config/livesrc', os.path.join(root, 'deploy', 'openwrt', 'files', 'etc', 'config', 'livesrc'), 0o644),
])

def ar_write(fp, name, data):
    hdr = f'{name:<16}{0:<12}{0:<6}{0:<6}{100644:<8}{len(data):<10}`\n'.encode('ascii')
    assert len(hdr) == 60
    fp.write(hdr)
    fp.write(data)
    if len(data) % 2:
        fp.write(b'\n')

with open(out, 'wb') as fp:
    fp.write(b'!<arch>\n')
    ar_write(fp, 'debian-binary', b'2.0\n')
    ar_write(fp, 'control.tar.gz', control_tar)
    ar_write(fp, 'data.tar.gz', data_tar)

print('已生成 ipk:', out, f'({os.path.getsize(out)} bytes)')
PY

cat <<EOF

传入路由器后安装（需先确保 node -v >= 22.5）：
  opkg install livesrc_1.0.0-1_${ARCH}.ipk
  /etc/init.d/livesrc enable
  /etc/init.d/livesrc start
访问 http://<路由器IP>:8787
EOF
