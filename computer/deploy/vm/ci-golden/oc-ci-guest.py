#!/usr/bin/python3
# oc-ci's agent inside a CI microVM (work 168), installed into the golden image
# by build.sh as /usr/local/sbin/oc-ci-guest (unit oc-ci-guest.service, root).
# The host side is computer/src/ci/guest.ts; it reaches this through the VM's
# vsock (Cloud Hypervisor's hybrid vsock: `CONNECT 1024` on the host socket).
#
# JSON lines, one connection at a time:
#   {"op":"ping"}                                       -> {"t":"pong"}
#   {"op":"prep","epochMs":..,"hostname":..,"machineId":..,"seed":"<base64>"}
#                                                       -> {"t":"prepped"}
#   {"op":"run","jitConfig":".."}                       -> {"t":"out","line":..}* {"t":"exit","code":N}
#
# Every clone wakes from the same snapshot: same clock (stale by however long
# the golden sat), hostname, machine-id and kernel RNG state. `prep` replaces
# all four before any job code runs. `run` starts the runner once per boot, as
# user runner; a dropped connection kills it (the host destroys the VM anyway).
import base64
import fcntl
import json
import os
import re
import signal
import socket
import struct
import subprocess
import sys
import time

PORT = int(os.environ.get("OC_CI_GUEST_PORT", "1024"))
RUNNER_DIR = os.environ.get("OC_CI_RUNNER_DIR", "/opt/runner")
RUNNER_USER = os.environ.get("OC_CI_RUNNER_USER", "runner")
RNDADDENTROPY = 0x40085203
RNDRESEEDCRNG = 0x5207
ran = False


def send(conn, msg):
    conn.sendall((json.dumps(msg) + "\n").encode())


def prep(m):
    time.clock_settime(time.CLOCK_REALTIME, m["epochMs"] / 1000.0)
    seed = base64.b64decode(m["seed"])
    with open("/dev/urandom", "wb") as r:
        # struct rand_pool_info { int entropy_count (bits); int buf_size; __u32 buf[]; }
        fcntl.ioctl(r, RNDADDENTROPY, struct.pack("ii", len(seed) * 8, len(seed)) + seed)
        try:
            fcntl.ioctl(r, RNDRESEEDCRNG)
        except OSError:
            pass
    mid = m["machineId"]
    if not re.fullmatch(r"[0-9a-f]{32}", mid):
        raise ValueError("machineId must be 32 hex digits")
    with open("/etc/machine-id", "w") as f:
        f.write(mid + "\n")
    name = m["hostname"]
    if not re.fullmatch(r"[a-z0-9][a-z0-9-]{0,62}", name):
        raise ValueError("bad hostname")
    socket.sethostname(name)
    with open("/etc/hostname", "w") as f:
        f.write(name + "\n")
    with open("/etc/hosts") as f:
        hosts = [l for l in f.read().splitlines() if not l.startswith("127.0.1.1")]
    with open("/etc/hosts", "w") as f:
        f.write("\n".join(hosts + [f"127.0.1.1 {name}"]) + "\n")


def run(conn, m):
    global ran
    if ran:
        raise RuntimeError("this VM ran its job already")
    ran = True
    cmd = ["runuser", "-u", RUNNER_USER, "--", f"{RUNNER_DIR}/run.sh", "--jitconfig", m["jitConfig"]]
    p = subprocess.Popen(cmd, cwd=RUNNER_DIR, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                         start_new_session=True, env={"PATH": "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin",
                                                      "HOME": f"/home/{RUNNER_USER}", "LANG": "C.UTF-8"})
    try:
        for raw in p.stdout:
            send(conn, {"t": "out", "line": raw.decode("utf-8", "replace").rstrip("\n")})
        send(conn, {"t": "exit", "code": p.wait()})
    except OSError:
        os.killpg(p.pid, signal.SIGKILL)
        raise


def serve(conn):
    buf = b""
    while True:
        d = conn.recv(65536)
        if not d:
            return
        buf += d
        while b"\n" in buf:
            line, buf = buf.split(b"\n", 1)
            if not line.strip():
                continue
            try:
                m = json.loads(line)
                op = m.get("op")
                if op == "ping":
                    send(conn, {"t": "pong"})
                elif op == "prep":
                    prep(m)
                    send(conn, {"t": "prepped"})
                elif op == "run":
                    run(conn, m)
                else:
                    send(conn, {"t": "error", "error": f"unknown op {op}"})
            except OSError:
                raise
            except Exception as e:  # noqa: BLE001 (answer the host, keep serving)
                send(conn, {"t": "error", "error": str(e)})


def main():
    s = socket.socket(socket.AF_VSOCK, socket.SOCK_STREAM)
    s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    s.bind((socket.VMADDR_CID_ANY, PORT))
    s.listen(4)
    print(f"oc-ci-guest on vsock port {PORT}", flush=True)
    while True:
        conn, _ = s.accept()
        try:
            serve(conn)
        except OSError as e:
            print(f"connection: {e}", file=sys.stderr, flush=True)
        finally:
            conn.close()


if __name__ == "__main__":
    main()
