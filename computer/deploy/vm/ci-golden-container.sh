#!/usr/bin/env bash
# The golden disk's root filesystem as a container image (opencomputer work 168 PR 7): the CI
# overflow runner's base (computer/offload/ci-runner/Dockerfile, FROM it), so that a job that
# overflows to the cloud finds GitHub's ubuntu-24.04 toolset as on a computer. Main's
# ci-golden.yml runs it on the disk it built and pushes ghcr.io/diggerhq/oc-ci-runner:<tag>
# (the whole disk) and :<tag>-slim (the most used tools; the cloud's image build has little
# room, see below).
#
#   ci-golden-container.sh <rootfs> full|slim <outdir>   the layers, out of a mounted root filesystem
#   ci-golden-container.sh push <outdir> <ref>           an image of them at <ref>; prints its digest
#
# Not in ci-golden/: a change here makes no new disk (the images' tags are the disk's; a tag
# that exists is not built again, so a change for a disk already published needs a new disk).
#
# The layers: the tree in path order, cut where a layer reaches CHUNK_MIB (directories bigger
# than that are split below them), each a gzip tar (the cloud's builder takes gzip only, not
# zstd) with its parent directories at its head. Neither image has what only a VM needs (the
# kernel and its modules, firmware, /boot, snaps) nor a machine's state (logs, apt's lists,
# /etc/hostname, /etc/resolv.conf). The image's environment is the disk's /etc/environment
# ($HOME as runner's), as a job's is on a computer; it runs as root (the overflow runner's
# entrypoint starts dockerd and drops to runner for the job).
#
# slim keeps Ubuntu, apt's tools (shellcheck, jq, build tools, clang's default), Docker with
# buildx and compose, git, node, python, the default go and Java (temurin 17, maven), yq, gh,
# the aws, az and gcloud CLIs and the Actions runner; it drops the tool cache but go, Android,
# .NET, Haskell, Swift, Julia, Rust, PowerShell and its modules, the browsers and their drivers,
# conda, Homebrew, vcpkg, other JDKs and LLVMs, the databases. Its size is printed (target:
# under ~6 GB: the cloud's image build reportedly has ~7.2 GB free).
#
# Env: CHUNK_MIB [2048 for full, 1024 for slim]; CRANE [crane].
set -euo pipefail

log() { printf '==> %s\n' "$*" >&2; }
die() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

# Both: what only a VM or one machine has. "x" drops x; "x/*" keeps x, empty.
COMMON_EXCLUDES=(
  'proc/*' 'sys/*' 'dev/*' 'run/*' 'tmp/*' 'var/tmp/*' 'mnt/*' 'media/*' 'boot/*' lost+found swap.img
  usr/lib/modules usr/lib/firmware snap var/snap var/lib/snapd var/cache/snapd
  'var/log/*' 'var/cache/apt/*' 'var/lib/apt/lists/*' var/lib/cloud etc/hostname etc/resolv.conf
  etc/machine-id var/lib/dbus/machine-id 'var/lib/docker/*' 'var/lib/containerd/*'
)
SLIM_EXCLUDES=(
  usr/local/lib/android usr/share/dotnet home/runner/.dotnet opt/ghc usr/local/.ghcup home/runner/.ghcup
  usr/share/swift 'usr/local/julia*' usr/share/miniconda home/linuxbrew home/runner/.rustup home/runner/.cargo
  usr/local/share/powershell opt/microsoft/powershell usr/local/share/chromium 'usr/local/share/chromedriver*'
  usr/local/share/gecko_driver usr/local/share/edge_driver opt/google opt/microsoft usr/lib/firefox
  usr/local/share/vcpkg usr/share/kotlinc usr/share/sbt 'usr/share/gradle*' usr/share/az_*
  'usr/lib/postgresql' 'usr/lib/mysql' usr/local/lib/lein usr/share/java/selenium-server.jar
  usr/local/share/selenium 'usr/lib/llvm-1[0-7]' 'opt/pipx/venvs/ansible*' home/runner/.nvm
)

# The slim excludes that depend on the disk: the tool cache but the default go, the JDKs but 17.
slim_excludes() {
  local root=$1 d v go
  # Configure-Toolset.ps1 links the default's binaries: /usr/bin/go -> /opt/hostedtoolcache/go/<v>/x64/bin/go.
  go="$(readlink "$root/usr/bin/go" 2>/dev/null || true)"
  [[ $go == /* ]] && go="$root$go"
  for d in "$root"/opt/hostedtoolcache/*; do
    [[ -e $d ]] || continue
    [[ ${d##*/} == go ]] || { printf '%s\n' "${d#"$root"/}"; continue; }
    for v in "$d"/*; do
      [[ -n $go && $go == "$v"/* ]] || printf '%s\n' "${v#"$root"/}"
    done
  done
  for d in "$root"/usr/lib/jvm/*; do
    [[ -e $d && ${d##*/} != temurin-17* && ${d##*/} != .temurin-17* ]] && printf '%s\n' "${d#"$root"/}"
  done
  printf '%s\n' "${SLIM_EXCLUDES[@]}"
}

layers() {
  local root=$1 variant=$2 out=$3 chunk
  [[ -d $root/etc && -d $root/usr ]] || die "$root is not a root filesystem"
  case $variant in
    full) chunk=${CHUNK_MIB:-2048} ;;
    slim) chunk=${CHUNK_MIB:-1024} ;;
    *) die "full or slim, not $variant" ;;
  esac
  command -v pigz >/dev/null || die "needs pigz"
  rm -rf "$out"; mkdir -p "$out"
  { printf '%s\n' "${COMMON_EXCLUDES[@]}"; [[ $variant == slim ]] && slim_excludes "$root"; } > "$out/excludes"

  log "$variant: the layers' lists ($chunk MiB each)"
  python3 -I - "$root" "$out" "$chunk" <<'PY'
import fnmatch, os, stat, sys
root, out, chunk = sys.argv[1], sys.argv[2], int(sys.argv[3]) << 20
pats = [l.strip() for l in open(os.path.join(out, "excludes")) if l.strip()]
def excluded(rel):
    return any(fnmatch.fnmatchcase(rel, p) for p in pats)

# Each entry's size (a directory's: its tree's), kept entries only, in path order.
entries = []                         # (rel, size, is_dir)
def walk(rel):
    full = os.path.join(root, rel) if rel else root
    total = 0
    try:
        names = sorted(os.listdir(full))
    except OSError as e:
        sys.exit(f"ERROR: {full}: {e}")
    kids = []
    for n in names:
        r = f"{rel}/{n}" if rel else n
        if excluded(r):
            continue
        st = os.lstat(os.path.join(root, r))
        if stat.S_ISDIR(st.st_mode):
            i = len(entries); entries.append([r, 0, True]); s = walk(r) + 512; entries[i][1] = s
        else:
            s = (st.st_size if stat.S_ISREG(st.st_mode) else 0) + 512
            entries.append([r, s, False])
        total += s
    return total
total = walk("")

# Cut in path order: a directory that fits goes whole; a bigger one is cut below it.
layers, cur, size = [], [], 0
def flush():
    global cur, size
    if cur:
        layers.append(cur)
    cur, size = [], 0
i = 0
skip_under = None
for rel, s, is_dir in entries:
    if skip_under and (rel + "/").startswith(skip_under):
        continue
    skip_under = None
    if is_dir and s <= chunk:
        if size + s > chunk:
            flush()
        cur.append((rel, True)); size += s
        skip_under = rel + "/"
    else:
        own = 512 if is_dir else s
        if size + own > chunk:
            flush()
        cur.append((rel, False)); size += own
flush()

for n, items in enumerate(layers):
    paths = set()
    with open(os.path.join(out, f"layer-{n:03d}.list"), "wb") as f:
        for rel, whole in items:
            parts = rel.split("/")
            for k in range(1, len(parts)):
                p = "/".join(parts[:k])
                if p not in paths:
                    paths.add(p); f.write(p.encode("utf-8", "surrogateescape") + b"\0")
            if whole:
                for dp, dns, fns in os.walk(os.path.join(root, rel)):
                    drel = os.path.relpath(dp, root)
                    if drel not in paths:
                        paths.add(drel); f.write(drel.encode("utf-8", "surrogateescape") + b"\0")
                    dns[:] = sorted(d for d in dns if not excluded(f"{drel}/{d}"))
                    for x in sorted(fns):
                        r = f"{drel}/{x}"
                        if not excluded(r):
                            f.write(r.encode("utf-8", "surrogateescape") + b"\0")
                    # A symlink to a directory is listed by os.walk as a directory: tar it as one.
                    for d in list(dns):
                        if os.path.islink(os.path.join(dp, d)):
                            dns.remove(d); f.write(f"{drel}/{d}".encode("utf-8", "surrogateescape") + b"\0")
            elif rel not in paths:
                paths.add(rel); f.write(rel.encode("utf-8", "surrogateescape") + b"\0")
print(f"{len(layers)} layers, {total} bytes", file=sys.stderr)
PY

  local l b n=0 bytes=0 gz=0 t0=$SECONDS
  for l in "$out"/layer-*.list; do
    tar -C "$root" --null --no-recursion -T "$l" --numeric-owner --xattrs --totals -cf - 2> "${l%.list}.tar.log" \
      | pigz -6 > "${l%.list}.tar.gz" || { cat "${l%.list}.tar.log" >&2; die "tar of $l"; }
    b="$(sed -n 's/^Total bytes written: \([0-9]*\).*/\1/p' "${l%.list}.tar.log")"
    n=$((n + 1)); bytes=$((bytes + ${b:-0})); gz=$((gz + $(stat -c %s "${l%.list}.tar.gz")))
  done
  # The disk's /etc/environment, as the image's environment.
  python3 -I - "$root/etc/environment" > "$out/env" <<'PY'
import re, sys
for line in open(sys.argv[1]):
    m = re.match(r'^([A-Za-z_][A-Za-z0-9_]*)=(.*)$', line.strip())
    if not m:
        continue
    v = m.group(2)
    if len(v) >= 2 and v[0] == v[-1] and v[0] in "\"'":
        v = v[1:-1]
    print(f"{m.group(1)}={v.replace('$HOME', '/home/runner')}")
PY
  printf '{"variant":"%s","layers":%d,"bytes":%d,"gzipBytes":%d}\n' "$variant" "$n" "$bytes" "$gz" > "$out/layers.json"
  log "$variant: $n layers, $((bytes >> 20)) MiB, $((gz >> 20)) MiB gzip, in $((SECONDS - t0)) s"
}

push() {
  local out=$1 ref=$2 crane=${CRANE:-crane} args=() e digest
  [[ -s $out/layers.json ]] || die "no layers in $out"
  for l in "$out"/layer-*.tar.gz; do args+=(-f "$l"); done
  log "push $ref"
  "$crane" append --oci-empty-base --platform linux/amd64 "${args[@]}" -t "$ref" >/dev/null
  local menv=()
  while IFS= read -r e; do menv+=(--env "$e"); done < "$out/env"
  # The config: amd64 Linux, the environment, root, /home/runner, bash.
  "$crane" mutate "$ref" --set-platform linux/amd64 "${menv[@]}" --user root --workdir /home/runner \
    --cmd /bin/bash --label "org.opencontainers.image.source=https://github.com/diggerhq/opencomputer" \
    -t "$ref" >/dev/null
  digest="$("$crane" digest "$ref")"
  [[ $digest =~ ^sha256:[0-9a-f]{64}$ ]] || die "no digest for $ref"
  echo "$digest"
}

case "${1:-}" in
  push) (($# == 3)) || die "usage: ci-golden-container.sh push <outdir> <ref>"; push "$2" "$3" ;;
  -h|--help|"") sed -n '2,/^set -euo/p' "$0" | sed '$d; s/^# \{0,1\}//'; exit 0 ;;
  *) (($# == 3)) || die "usage: ci-golden-container.sh <rootfs> full|slim <outdir>"; layers "$1" "$2" "$3" ;;
esac
