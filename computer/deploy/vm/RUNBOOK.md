# Computer runbook: the client relay (work 084) and the model proxy (work 097)

What runs on a computer for the Computer API's WebSocket and `/files`, where
its logs are, and how to find why a client cannot connect. The model proxy,
which every session's model requests go through, is [at the end](#the-model-proxy-work-097). Commands run as
root on the computer (Azure Run Command or a shell through the host).

## The pieces

| Piece | Where | Owns |
|---|---|---|
| Wire Worker | blue, `wire.opencomputer.dev` | Checks the key (Workers KV, `sha256(key)`) or ticket on the upgrade, signs `X-Wire-*` headers, forwards through the computer's tunnel. Nothing per frame. |
| Tunnel | cloudflared, a child of the host (`src/host/cloudflared.ts`) | Ingress `<tunnelId>.w.opencomputer.dev` → `127.0.0.1:7071` (previews keep `127.0.0.1:7070`). Config is the tunnel's, written by blue. |
| Relay | `slack-presence-wire.service`, user `sp-wire`, `dist/wire.js` (`src/wire/`) | Verifies the edge signature, holds connections, frames each session to its writer, serves `/files`. No credential, no session logic. |
| Host wire link | the host (`src/host/wire-link.ts`), `$SP_RUN/wire/wire.sock`, 0660 `:sp-wire` | Gives the relay the edge key, who may attach to what, where each session's writer is, terminals and workspace files. |
| Writer | the session's runner, or the host's session writer while it has none: `$SP_RUN/runners/<id>.api.sock` | The session's journal, replay and writes. |

The relay unit runs only on a computer whose host is `sp-host`
(`/etc/slack-presence/host-user-sp-host`, `deploy/vm/sp-host.sh migrate`) and
whose release has `dist/wire.js`; elsewhere `systemctl status` shows the
condition failed, and that is expected. `sp-host.sh revert` stops it.

The unit: `Restart=always` (1 s), `MemoryMax=256M`, `TasksMax=256`, loopback
only (`IPAddressAllow=localhost`), no capabilities, no sudo, `/data`
inaccessible, none of `host.env`. A restart closes every client with `1012`;
clients reconnect and reattach with `after`, losing nothing.

## Logs and health

```sh
systemctl status slack-presence-wire
journalctl -u slack-presence-wire -n 200 --no-pager      # the relay
journalctl -u slack-presence-host -n 200 --no-pager | grep -i wire   # the host's side of the link
curl -s 127.0.0.1:7071/health                            # {"host":true,"key":true,"connections":N}
ls -l /run/slack-presence/wire/                          # wire.sock: <host user>:sp-wire 0660
id sp-wire; id sp-host                                   # sp-wire in agent; sp-host in agent and sp-wire
sysctl kernel.yama.ptrace_scope                          # 1
```

`/health` answers 503 until the host link is up and the host has sent the edge
key; until then a signed upgrade is accepted and closed with `4503` (an
unsigned one gets HTTP 401 before any handshake).

The relay's counters (connections, attaches, errors by code, detaches by
reason, close codes, per-frame overhead) go to the host each minute over
`wire.sock`, and the host ships them with telemetry label `wire`; they are not
in the relay's journal. Its journal has start, stop, the host link and errors.

## Close codes, as the client sees them

| Code | Meaning | Look at |
|---|---|---|
| HTTP 401 before the upgrade | X-Wire-Auth missing, malformed or outside its expiry window | the caller is not the Worker (a local process), or clock skew |
| HTTP 403 before the upgrade | edge signature does not verify | the Worker's signing key vs the key in the host's `welcome` (a key rotation not yet pushed); clock skew |
| `4503 {"retryAfterMs"}` | relay up, host link or edge key not | `/health`; the host's log; `wire.sock` permissions |
| `4400` | the client did not offer `opc.v1`, or its build is retired | the client |
| `4029` | more than 50 connections for one member | a client leaking connections |
| `4001` | credential expired or revoked (ticket hour, key `expiresAt`, revocation pushed by blue) | expected; the client reconnects with a fresh credential |
| `4008` | the client stopped reading (over 16 MiB waited to be sent) | the client or its network |
| `1009` | a client frame over 1 MiB | the client |
| `1001` | two missed pings | network; cloudflared restarts |
| `1012` | the relay restarted (deploy, crash, OOM) | `journalctl -u slack-presence-wire`; `systemctl show -p NRestarts slack-presence-wire` |
| `1006` (no close frame) | the connection was cut below the relay | the tunnel or the Worker |

## Triage: "the client cannot connect"

Walk the path from the outside in, and stop at the first step that fails.

1. **KV (the credential).** `opc` gets 401 or the Worker refuses the upgrade:
   the key is missing from Workers KV, revoked or expired, or its record names
   another computer or `tunnelId`. Check in blue that the key exists and that
   its KV record (`sha256(key)`) has this computer's current `tunnelId` (a
   tunnel change rewrites every key's record). A revocation takes up to 60 s
   to leave KV.
2. **Worker.** `wrangler tail` on the wire Worker (`wrangler.wire.jsonc`):
   the upgrade arrives, the KV lookup hits, and the tunnel fetch is made.
   An accepted upgrade closed at once with a code is the Worker refusing
   (browsers would see only `1006` for a failed upgrade, so it accepts first).
3. **Tunnel.** On the computer: `journalctl -u slack-presence-host | grep cloudflared`
   (running, registered, not restarting). The tunnel's config must have the
   `w.` ingress to `127.0.0.1:7071`; without it the Worker's fetch gets a
   cloudflared 404 or 502. `curl -s 127.0.0.1:7070/` answering means the
   tunnel's other leg (previews) is fine and the problem is the wire rule.
4. **Relay.** `systemctl status slack-presence-wire` (active? condition
   failed means not sp-host or no `dist/wire.js`: migrate, or redeploy a
   release with the bundle), then `curl 127.0.0.1:7071/health`.
   `"host":false` → step 5's host side; `"key":false` → the host has no edge
   key yet (no `welcome` with it from blue since the host started). A 403 in
   the relay log is a signature the relay could not verify (see the table).
   Many restarts → `journalctl -u slack-presence-wire -p warning`, OOM kills
   in `journalctl -k | grep -i oom`.
5. **Writer.** Connected but a session will not attach or its events stop:
   `session_not_found` → the session is not in this member's access list
   (the host's view from blue); `unavailable` → no writer socket: is the
   runner alive (`ls -l /run/slack-presence/runners/<cs_id>.api.sock`, mode
   0660, group agent) or, with no runner, the host's session writer; a
   suspended session replays but does not resume without `resume`. The host
   log has the writer's side.

## Restarting and rolling back

```sh
systemctl restart slack-presence-wire     # clients see 1012 and reconnect
systemctl stop slack-presence-wire        # the API's live wire is down; HTTP reads still work (served by blue)
```

By hand on one host, when nothing else reaches it (as root, over SSH or the
serial console; no network needed):

```sh
sp-rollback list      # the releases built here, the current one, what is refused
sp-rollback           # back to the release replaced last; restarts the host agent
sp-rollback allow     # let self-update pull the refused release again
```

`sp-rollback` (`deploy/vm/rollback.sh`) is the copy of the release that ran
before the current one, so the current release cannot have broken it. The
release it leaves is refused: `self-update.sh` does not pull it again, and
pulls the next one as usual. Every host at once is the deploy repository's
rollback.

A release rollback (`self-update.sh` to an older commit) restarts the relay
with that release's bundle. The relay keeps no state of its own: restarting it
never loses an event.

## The model proxy (work 097)

`oc-modelproxy.service`, user `modelproxy`, `/usr/local/libexec/oc-modelproxy`
(`modelproxy/`, its README). `deploy/vm/modelproxy.sh install` puts it there on
every provision and code-only update, from the release (`deploy/bundle.sh`
builds the binary into it; nothing is compiled on a computer), with the
shipped profiles in `/etc/oc-modelproxy/profiles.d/`. Before it installs
anything it runs the new binary's `-check` on the profile set it would serve;
on a failure nothing changes and the installed proxy keeps serving.

| Socket | Owner | Who |
|---|---|---|
| `/run/oc-modelproxy/api.sock` | `modelproxy:agent` 0660 | the sessions' model clients (the host's `SP_MODEL_SOCKET`) |
| `/run/oc-modelproxy/control.sock` | `modelproxy:sp-host` 0660 | the host only (`SP_MODEL_PROXY`, set by `sp-host.sh migrate`) |

Both are socket units, so a restart refuses no connection. A new binary or
profile is a handoff (`systemctl reload oc-modelproxy`: SIGUSR2, a replacement
with the same command line, the old process drains up to 630 s); only a
changed unit file restarts it. A reload during a drain is ignored: the new
binary waits for the next one. Files in `profiles.d` that a release does not
ship are kept and checked with the rest.

```sh
systemctl status oc-modelproxy oc-modelproxy-api.socket oc-modelproxy-control.socket
journalctl -u oc-modelproxy -n 200 --no-pager            # JSON lines: ready, bound, denied, handoff
/usr/local/libexec/oc-modelproxy -version                # the release commit it was built from
/usr/local/libexec/oc-modelproxy -check -profiles /etc/oc-modelproxy/profiles.d
journalctl -u slack-presence-host | grep -i 'model proxy'   # the host's side: down for 30 s, rebinds
```

No proxy (not installed, or the host has no `SP_MODEL_PROXY`, as on a
computer not migrated to `sp-host`): the host logs an error and no session
starts; the person sees "This computer's model proxy is not running." A
session bound to no credential gets the host's reason in the thread.

## CI runners (work 168)

`oc-ci.service`, user `oc-ci`, in `ci.slice`: GitHub Actions jobs, each in a
Cloud Hypervisor VM restored from a golden image's snapshot
(`src/ci/`). `deploy/vm/ci-runner.sh install` runs on every provision and
code-only update and puts down everything CI needs (pinned, sha256-checked
`cloud-hypervisor`, `ch-remote`, `CLOUDHV.fd`; the root helper
`/usr/local/libexec/oc-ci/oc-ci-vm`, which oc-ci runs by `sudo -n`; the
units), but starts nothing and carves nothing out of the sessions' limits
unless CI is on here: `/etc/opencomputer/ci.enabled`. Nothing calls the
service yet; the host will, from the gateway (work 168 PR 4).

```sh
bash /opt/slack-presence/current/deploy/vm/ci-runner.sh enable    # marker, ci.slice, oc-ci-net + oc-ci
bash /opt/slack-presence/current/deploy/vm/ci-runner.sh disable   # running jobs are cancelled; session limits back
cat /etc/opencomputer/ci.no-kvm                                   # present: no svm/vmx here, CI cannot run
cat /etc/systemd/system/ci.slice                                  # its cores (AllowedCPUs) and MemoryMax
```

Turning CI on moves 4 whole cores (the highest-numbered) and half the RAM to
`ci.slice` on a 16 vCPU / 64 GiB computer, and lowers the sessions' caps by
as much (formulas in `limits.sh`).

`<root>` below is `/ci` when the computer has CI's own disk (a second Premium
SSD v2 disk at LUN 1, which the gateway attaches when CI is enabled for the
computer), else `/data/ci`. `oc-ci-disk` (`deploy/vm/ci-disk.sh`, run by
`oc-ci-disk.service` before oc-ci and `oc-ci-disk.timer` every 2 minutes)
formats that disk only when it is blank (ext4, label `oc-ci`), mounts it at
`/ci` from fstab (`nofail`), and sets `OC_CI_ROOT` in `ci.env`. It changes the
root only when oc-ci runs no clone, copying the goldens to `/ci` the first
time; `/data/ci` keeps its own copy. A disk with any other filesystem is never
touched (`journalctl -u oc-ci-disk` says why), and CI stays on `/data/ci`. An
`OC_CI_ROOT` set to another path is left alone. The disk is 512 GiB
(`CI_DISK_GIB`); one made at 256 is grown in place when CI is next synced
(the gateway's `enableCiDisk`; Premium SSD v2 grows online), and
`oc-ci-disk` grows `/ci`'s ext4 online (`resize2fs`) once the disk is 1 GiB
bigger than it. A smaller size is refused (409): disks never shrink.

```sh
journalctl -u oc-ci-disk -n 20                                    # what it found, formatted, mounted, switched
ls -l /dev/disk/azure/data/by-lun/ /dev/disk/azure/scsi1/ 2>/dev/null   # lun1: CI's disk is attached
grep OC_CI_ROOT /etc/opencomputer/ci.env; findmnt /ci
```

| Where | What |
|---|---|
| `/run/oc-ci/control.sock` | `oc-ci:sp-host` 0660: `status`, `health`, `assign`, `drain` |
| `<root>/golden/<name>/`, `golden/current` | golden images: `ghcr-<digest>` pulled from the release's pin (below), or built by hand (`deploy/vm/ci-golden/build.sh <name>`) |
| `/dev/shm/oc-ci/<name>/` | the current golden's snapshot, staged in RAM at start |
| `<root>/clones/<k>/` | clone k's overlay, sockets, serial log; seen by its VM as `/run/oc-ci-vm` |
| `<root>/logs/<jobId>.log` | a finished job's runner output (the newest 50) |
| `oc-ci-vm-<k>.service`, netns `oc-ci-<k>`, veth `vh-ci-<k>` (10.200.k.1/30) | clone k's VMM, network |
| `oc-ci-net.service` | the host's rules: `iptables -S OC-CI-FWD`; clones reach the internet and Azure DNS only |

```sh
cd /opt/slack-presence/current
sudo -u oc-ci ./node_modules/.bin/tsx src/ci/main.ts status           # slots, golden, clones, recent jobs
journalctl -u oc-ci -o cat | jq -c 'select(.level != "info")'          # JSON lines: clone.*, golden.*, reaper.*
sudo -u oc-ci ./node_modules/.bin/tsx src/ci/main.ts assign test-1 2x8 < jitconfig   # one job by hand
sudo -u oc-ci ./node_modules/.bin/tsx src/ci/main.ts drain --timeout 600             # take no jobs, wait
systemctl list-units 'oc-ci-vm-*'; ip netns list
```

### CI's golden image

Main's CI builds the golden's disk (`.github/workflows/ci-golden.yml`, on the
`ubuntu-16-64-20` larger runner, 16 vCPU / 64 GB with `/dev/kvm`; a fork's pull
request builds on `ubuntu-latest` and never pushes) in two parts:

- **The base** (`ci-golden/build.sh --base`, ~50 min): GitHub's own ubuntu-24.04
  runner image, from actions/runner-images at the release `ci-golden/base/base.env`
  pins (`RUNNER_IMAGES_TAG` and its commit; `ci-golden/base/runner-images.sh` runs
  its Packer template's scripts in order and its tests); ~60 GB used of a 100 GB
  disk. Tagged `base-<tree of deploy/vm/ci-golden/base>`, so it is rebuilt only
  when that directory changes. `.github/workflows/ci-golden-bump.yml` checks
  weekly for a newer release and opens a draft pull request moving the pin, with
  its build started.
- **The layer** (`build.sh --layer`, minutes): ours on the base
  (`ci-golden/layer.sh`: the Actions runner in `/opt/runner`, the guest agent), a
  qcow2 overlay whose backing file is `base.qcow2`. Tagged `<tree of
  deploy/vm/ci-golden>`; its `disk.json` names the base by digest (`base.ref`).

Both are pushed zstd-compressed in 2 GiB parts to the public
`ghcr.io/diggerhq/oc-ci-golden` with a provenance attestation. The release pins
the layer by digest (`deploy/ci-golden.pin`, written by the release pipeline
with `deploy/ci-golden-pin.sh`; only a layer main built on a base main built).
On a computer with CI on, `oc-ci-golden.service` (`deploy/vm/ci-golden-pull.sh`;
started by `ci-runner.sh install`/`enable` and `oc-ci-golden.timer` every 30
minutes) pulls that digest anonymously when `golden/current` is not it, checks
every blob's sha256, and pulls the base it names into `golden/.base/<digest>.qcow2`
only when that is not there yet, so a new layer on the same base is a small pull.
It hard-links the base beside the layer as `base.qcow2`, boots the disk once and
snapshots it here (`build.sh --from`; 2x8 with hotplug room to 8x32) into
`golden/ghcr-<digest>`, makes it current, and moves oc-ci onto it: by itself
when oc-ci had no golden, by a restart only when it runs no job. Older `ghcr-*`
goldens go once nothing serves them, and a base once no golden links it. The
snapshot is never shipped: it holds vCPU state and is taken on the machine that
restores it.

Room on CI's disk: a pull needs the parts plus the disks they make plus 18 GiB,
and at least `PULL_MIN_FREE_GIB` (140 GiB) when it pulls a base; it refuses with
less. Until the old golden goes there are two: on one base, the base (~60 GB)
once and two layers with their snapshots; on two bases, ~70 GB each.

No pin in the release (one from before this, or cut while main's disk build
had not finished) leaves the golden as it is. To keep a golden built by hand,
set `OC_CI_GOLDEN_PULL=off` in `ci.env`; otherwise the next pull replaces
`current` (the hand-built one is kept on disk).

```sh
journalctl -u oc-ci-golden -n 30                                  # pinned, pulled, snapshotted, restarted
cat /opt/slack-presence/current/deploy/ci-golden.pin
jq . <root>/golden/current/golden.json <root>/golden/current/disk.json   # source digest; Ubuntu, runner, Docker
systemctl start oc-ci-golden                                      # now rather than at the next timer
```

A new base is built when `deploy/vm/ci-golden/base/` changes: a new
`RUNNER_IMAGES_TAG` and `RUNNER_IMAGES_COMMIT` in `base.env` (GitHub's weekly
image release, by the bump pull request; `runner-images.sh` fails at once if the
template's script list changed). A new layer alone when anything else in
`deploy/vm/ci-golden/` changes: a `RUNNER_VERSION` bump, the guest agent,
`layer.sh`, `build.sh`. A branch uses main's base when main built one for its
base tree, else builds `branch-base-<tree>`.

The same disk (the layer on its base, flattened) is the overflow runner's base image (`ci-golden.yml`'s
`container` job, on main and branches, never a pull request): its root
filesystem, without the kernel, snaps, caches, logs and machine identity, as
`ghcr.io/diggerhq/oc-ci-runner:<tag>` (all of it, GitHub's size: AWS Lambda's
MicroVM image build takes it), linux/amd64, gzip layers of ~2 GiB cut by
directory (`deploy/vm/ci-golden-container.sh`), public, with a provenance
attestation. `offload/ci-runner/Dockerfile` builds `FROM` its pinned digest
(`ARG BASE`); a new golden: re-pin it to main's `<tree>` digest.

### Restarts

A restart cancels every running job (SIGTERM is a drain with cancel), so
`ci-runner.sh install` restarts oc-ci onto a new release only when it is idle;
a busy one keeps its code until an update finds it idle. On start, the
service removes every clone's unit, namespace and directory it finds (nothing
is live yet), and every minute any that no job holds.
