/**
 * Signing in to ChatGPT from the page, with no terminal: OpenAI's device-code
 * sign-in, the one `codex login --device-auth` runs (codex-rs
 * `login/src/device_code_auth.rs`). The page asks for a one-time code, the
 * person enters it at auth.openai.com/codex/device, and the page's poll gets
 * an authorization code that it exchanges for the Codex CLI's tokens. OpenAI
 * answers these endpoints to any origin (CORS `*`), so the tokens go from
 * OpenAI to this tab and from here to the computer (`PUT agent/codex`), as
 * the CLI hands them over: they are never stored or logged here.
 */

const ISSUER = 'https://auth.openai.com'
// The Codex CLI's client, as the CLI's `model connect codex` uses.
const CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann'
export const CHATGPT_DEVICE_URL = `${ISSUER}/codex/device`
const PREVIEW = import.meta.env.VITE_PREVIEW === '1'

export interface ChatGPTCode {
  deviceAuthId: string
  /** What the person types, e.g. `V3D7-SXZ61`. */
  userCode: string
  intervalMs: number
  /** Epoch ms. OpenAI's codes last 15 minutes. */
  expiresAt: number
}

/** The Codex CLI's auth.json, what `PUT agent/codex` takes. */
export interface CodexAuthJson {
  auth_mode: 'chatgpt'
  tokens: { id_token: string; access_token: string; refresh_token: string }
}

/** `unreachable`: OpenAI didn't answer; `failed`: it answered with a refusal. */
export class ChatGPTSignInError extends Error {
  constructor(
    readonly kind: 'unreachable' | 'failed',
    message: string,
  ) {
    super(message)
    this.name = 'ChatGPTSignInError'
  }
}

async function call(url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, init)
  } catch (error) {
    if (init.signal?.aborted) throw error
    throw new ChatGPTSignInError('unreachable', "Couldn't reach ChatGPT.")
  }
}

export async function requestChatGPTCode(
  signal?: AbortSignal,
): Promise<ChatGPTCode> {
  if (PREVIEW) return previewCode()
  const response = await call(`${ISSUER}/api/accounts/deviceauth/usercode`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_id: CLIENT_ID }),
    signal,
  })
  const body = (await response.json().catch(() => null)) as {
    device_auth_id?: unknown
    user_code?: unknown
    usercode?: unknown
    interval?: unknown
    expires_at?: unknown
  } | null
  const userCode = body?.user_code ?? body?.usercode
  if (
    !response.ok ||
    typeof body?.device_auth_id !== 'string' ||
    typeof userCode !== 'string'
  )
    throw new ChatGPTSignInError(
      'failed',
      `ChatGPT didn't give a sign-in code (${String(response.status)}).`,
    )
  const interval = Number(body.interval)
  const expiresAt =
    typeof body.expires_at === 'string' ? Date.parse(body.expires_at) : NaN
  return {
    deviceAuthId: body.device_auth_id,
    userCode,
    intervalMs:
      Number.isFinite(interval) && interval > 0 ? interval * 1_000 : 5_000,
    expiresAt: Number.isFinite(expiresAt)
      ? expiresAt
      : Date.now() + 15 * 60_000,
  }
}

/**
 * One poll: null while the person hasn't approved yet, the tokens once they
 * have. OpenAI answers 403 or 404 while pending.
 */
export async function pollChatGPTCode(
  code: ChatGPTCode,
  signal?: AbortSignal,
): Promise<CodexAuthJson | null> {
  if (PREVIEW) return previewPoll()
  const response = await call(`${ISSUER}/api/accounts/deviceauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      device_auth_id: code.deviceAuthId,
      user_code: code.userCode,
    }),
    signal,
  })
  if (response.status === 403 || response.status === 404) return null
  const body = (await response.json().catch(() => null)) as {
    authorization_code?: unknown
    code_verifier?: unknown
  } | null
  if (
    !response.ok ||
    typeof body?.authorization_code !== 'string' ||
    typeof body.code_verifier !== 'string'
  )
    throw new ChatGPTSignInError(
      'failed',
      `ChatGPT refused the sign-in (${String(response.status)}).`,
    )
  return exchange(body.authorization_code, body.code_verifier, signal)
}

async function exchange(
  authorizationCode: string,
  codeVerifier: string,
  signal?: AbortSignal,
): Promise<CodexAuthJson> {
  const response = await call(`${ISSUER}/oauth/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      code: authorizationCode,
      redirect_uri: `${ISSUER}/deviceauth/callback`,
      client_id: CLIENT_ID,
      code_verifier: codeVerifier,
    }),
    signal,
  })
  const token = (await response.json().catch(() => null)) as {
    id_token?: unknown
    access_token?: unknown
    refresh_token?: unknown
  } | null
  if (
    !response.ok ||
    typeof token?.id_token !== 'string' ||
    typeof token.access_token !== 'string' ||
    typeof token.refresh_token !== 'string'
  )
    throw new ChatGPTSignInError(
      'failed',
      `ChatGPT didn't finish the sign-in (${String(response.status)}).`,
    )
  return {
    auth_mode: 'chatgpt',
    tokens: {
      id_token: token.id_token,
      access_token: token.access_token,
      refresh_token: token.refresh_token,
    },
  }
}

// The preview plays the person: they approve about five seconds after the
// page opens ChatGPT (see `noteChatGPTOpened`).
let previewApprovedAt = Infinity

/** The page opened ChatGPT's code page. Only the preview listens. */
export function noteChatGPTOpened() {
  if (PREVIEW)
    previewApprovedAt = Math.min(previewApprovedAt, Date.now() + 5_000)
}

function previewCode(): Promise<ChatGPTCode> {
  previewApprovedAt = Infinity
  return new Promise((resolve) =>
    setTimeout(
      () =>
        resolve({
          deviceAuthId: 'deviceauth_preview',
          userCode: 'K7QF-2MWXP',
          intervalMs: 1_000,
          expiresAt: Date.now() + 15 * 60_000,
        }),
      400,
    ),
  )
}

function previewPoll(): Promise<CodexAuthJson | null> {
  return Promise.resolve(
    Date.now() < previewApprovedAt
      ? null
      : {
          auth_mode: 'chatgpt',
          tokens: {
            id_token: 'preview',
            access_token: 'preview',
            refresh_token: 'preview',
          },
        },
  )
}
