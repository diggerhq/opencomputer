// The variables the platform sets in a session's container by name. The one list, for the host and the runner that set
// them and for the service, which lets no published bot be given a secret by any of these names (secrets.ts).
//
// Invariants, held by computer/src/host/sandbox/boot-env.test.ts:
// - every variable the host passes a runner is in RUNNER_ENV;
// - IMAGE_ENV is what the image's Containerfile sets, no more and no less.

/** What the host sets on every launch of a runner (computer/src/runner-env.ts). */
export const RUNNER_ENV = [
  'PATH', 'HOME', 'USER', 'SHELL', 'LANG', 'TMPDIR', 'CLAUDE_CONFIG_DIR', 'SP_RUN', 'SP_DATA', 'SP_DEFINITION', 'SP_VERSION', 'SP_RUNNER_WIRE',
  'SP_COMMITTER_NAME', 'SP_COMMITTER_EMAIL', 'SP_REAL_GH', 'SP_REAL_OPENCOMPUTER', 'SP_FAKE_SLACK', 'SP_SLACK_API_URL', 'MODEL', 'FOLD_AT', 'WORKDIR',
  'PERMISSION_MODE', 'DISABLE_AUTOUPDATER', 'GIT_CONFIG_GLOBAL', 'GIT_CONFIG_NOSYSTEM', 'SP_REGION', 'SP_SUBSTRATE',
  'SP_PROMPT_CACHE_TTL', 'SP_CONTEXT_WINDOW', 'SP_COMPACT_AT', 'SP_PROMPT_GUARD', 'SP_CODEX_BIN', 'SP_CODEX_PEER_CHECK',
  // Set by a container's Create (work 103); empty elsewhere, and then the runner serves no preview socket.
  'SP_PREVIEW_SOCKET',
  // Unset on a computer's host, but inherited each would run a session's code in, or route the traffic of,
  // another session's runner. The host's own value when it has one (a laptop's proxy).
  'NODE_OPTIONS', 'NODE_PATH', 'NODE_EXTRA_CA_CERTS', 'LD_PRELOAD', 'LD_LIBRARY_PATH', 'BASH_ENV',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy',
] as const;

/** What the image sets for every process in the container (computer/deploy/image/Containerfile). */
export const IMAGE_ENV = [
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'LANG', 'TMPDIR', 'PLAYWRIGHT_BROWSERS_PATH', 'SP_CODEX_BIN', 'SP_REAL_GH', 'SP_REAL_OPENCOMPUTER',
  'SP_MODEL_SOCKET', 'DISABLE_AUTOUPDATER', '__VITE_ADDITIONAL_SERVER_ALLOWED_HOSTS',
] as const;
