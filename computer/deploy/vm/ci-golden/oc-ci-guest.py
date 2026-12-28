#!/usr/bin/python3
# oc-ci's agent inside a CI VM (work 168), installed into the golden image
# by build.sh as /usr/local/sbin/oc-ci-guest (unit oc-ci-guest.service, root).
# The host side is computer/src/ci/guest.ts; it reaches this through the VM's
# vsock (Cloud Hypervisor's hybrid vsock: `CONNECT 1024` on the host socket).
#
# JSON lines, one connection at a time:
#   {"op":"ping"}                                       -> {"t":"pong"}
#   {"op":"prep","epochMs":..,"hostname":..,"machineId":..,"seed":"<base64>","cpus":N}
#                                                       -> {"t":"prepped"}
#   {"op":"run","jitConfig":".."}                       -> {"t":"out","line":..}* {"t":"exit","code":N}
#   {"op":"reject","jitConfig":"..","message":".."}     -> as run
#
# `reject` (work 168 PR 4) is how the platform fails a queued job it will not
# run: GitHub cannot fail one queued job, so a runner takes it with
# ACTIONS_RUNNER_HOOK_JOB_STARTED set to a root-owned script that prints the
# message and exits 1. The runner fails the job at "Set up job", before any of
# its steps; the VM is destroyed after it like every other. The hook is written
# before the runner starts and nothing else is run, so a reject never runs user
# code. An image without this op answers "unknown op" and the job is not taken.
#
# Every clone wakes from the same snapshot: same clock (stale by however long
# the golden sat), hostname, machine-id and kernel RNG state. `prep` replaces
# all four before any job code runs. `cpus` (optional) is the job's vCPU count:
# a clone resized after restore gets its extra vCPUs hot-added offline, and
# nothing in the image onlines them (verified 2026-12-11: a 4x16 clone of a 2x8
# golden had 16 GiB but nproc 2), so prep onlines them and waits for them. `run` starts the runner once per boot, as
# user runner, with /etc/environment's variables as GitHub's runners have them;
# a dropped connection kills it (the host destroys the VM anyway).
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
REJECT_DIR = "/etc/oc-ci-reject"
RNDADDENTROPY = 0x40085203
RNDRESEEDCRNG = 0x5207
ran = False


def send(conn, msg):
    conn.sendall((json.dumps(msg) + "\n").encode())


def online_count():
    n = 0
    with open("/sys/devices/system/cpu/online") as f:
        for part in f.read().strip().split(","):
            a, _, b = part.partition("-")
            n += int(b or a) - int(a) + 1
    return n


def online_cpus(want, timeout=10.0):
    """Online every hot-added vCPU until `want` are online (they appear as the guest handles the ACPI event)."""
    deadline = time.monotonic() + timeout
    while True:
        for name in os.listdir("/sys/devices/system/cpu"):
            p = f"/sys/devices/system/cpu/{name}/online"
            if not re.fullmatch(r"cpu[0-9]+", name) or not os.path.exists(p):
                continue
            try:
                with open(p) as f:
                    if f.read().strip() == "1":
                        continue
                with open(p, "w") as f:
                    f.write("1")
            except OSError:
                pass
        n = online_count()
        if n >= want:
            return
        if time.monotonic() > deadline:
            raise RuntimeError(f"{n} vCPUs online after {timeout:.0f} s, the job needs {want}")
        time.sleep(0.05)


def prep(m):
    if m.get("cpus") is not None:
        online_cpus(int(m["cpus"]))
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


def reject_hook(message):
    """The job-started hook of a reject: root-owned, read-only to the runner; prints the message, exits 1."""
    if not isinstance(message, str) or not message.strip() or len(message) > 2000:
        raise ValueError("reject needs a message of at most 2000 characters")
    os.makedirs(REJECT_DIR, mode=0o755, exist_ok=True)
    os.chmod(REJECT_DIR, 0o755)
    msg = os.path.join(REJECT_DIR, "message")
    with open(msg, "w") as f:
        f.write(message.rstrip("\n") + "\n")
    os.chmod(msg, 0o644)
    hook = os.path.join(REJECT_DIR, "job-started.sh")
    with open(hook, "w") as f:
        # The message is read from its file, never interpolated into the script.
        f.write(f"#!/bin/sh\n# oc-ci reject (work 168): fail the job before its first step.\ncat {msg}\nexit 1\n")
    os.chmod(hook, 0o755)
    return hook


def runner_env():
    """The runner's environment: /etc/environment, as on GitHub's runners (runner-images
    puts PATH, ImageOS, the tool cache's and the tools' variables there), then ours."""
    env = {"PATH": "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", "LANG": "C.UTF-8"}
    home = f"/home/{RUNNER_USER}"
    try:
        with open("/etc/environment") as f:
            for line in f:
                k, sep, v = line.strip().partition("=")
                if not sep or not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", k):
                    continue
                if len(v) >= 2 and v[0] == v[-1] and v[0] in "\"'":
                    v = v[1:-1]
                env[k] = v.replace("$HOME", home)
    except FileNotFoundError:
        pass
    env["HOME"] = home
    return env


def run(conn, m, hook=None):
    global ran
    if ran:
        raise RuntimeError("this VM ran its job already")
    ran = True
    env = runner_env()
    if hook:
        env["ACTIONS_RUNNER_HOOK_JOB_STARTED"] = hook
    cmd = ["runuser", "-u", RUNNER_USER, "--", f"{RUNNER_DIR}/run.sh", "--jitconfig", m["jitConfig"]]
    p = subprocess.Popen(cmd, cwd=RUNNER_DIR, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                         start_new_session=True, env=env)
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
                elif op == "reject":
                    # The hook first: if it cannot be written, no runner starts.
                    run(conn, m, reject_hook(m.get("message")))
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
