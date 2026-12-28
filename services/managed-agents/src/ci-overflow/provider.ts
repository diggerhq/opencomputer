// The overflow runners' cloud API over REST with SigV4 (aws4fetch), for CI overflow (work 168 PR 5).
// The Worker has no SDK, so this signs the requests itself.
//
// Invariants:
// - Requests are signed in the region they go to; nothing here retries on its own (aws4fetch's
//   retries are bypassed: the launcher decides, and fails over to the next region).
// - An error carries AWS's error type, so the launcher can tell quota and capacity (fail over) from
//   everything else (give up).
// - Terminating a runner that is already gone is success.
// - The API's own names (host, signing service, paths, ARN resource type, id field) are in WIRE and
//   nowhere else.

import { AwsV4Signer } from "aws4fetch";

/** The cloud API's wire names. */
export const WIRE = {
  service: "lambda",
  apiVersion: "2025-09-09",
  instances: "/microvms",
  images: "/microvm-images",
  managedImages: "/managed-microvm-images",
  imageResource: "microvm-image",
  idField: "microvmId",
} as const;

export function apiBase(region: string): string {
  return `https://${WIRE.service}.${region}.amazonaws.com/${WIRE.apiVersion}`;
}

/** An image's ARN, from its name. */
export function imageArnFor(partition: string, region: string, accountId: string, name: string): string {
  return `arn:${partition}:${WIRE.service}:${region}:${accountId}:${WIRE.imageResource}:${name}`;
}

export interface AwsCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

export type RunnerState = "PENDING" | "RUNNING" | "SUSPENDING" | "SUSPENDED" | "TERMINATING" | "TERMINATED";

export interface RunRunnerInput {
  imageIdentifier: string;
  imageVersion?: string;
  clientToken: string;
  maximumDurationInSeconds: number;
  idlePolicy: { maxIdleDurationSeconds: number; suspendedDurationSeconds: number; autoResumeEnabled: boolean };
  logging?: { disabled: Record<string, never> } | { cloudWatch: { logGroup: string } };
}

/** One overflow runner instance. */
export interface RunnerInstance {
  id: string;
  state?: RunnerState;
  endpoint?: string;
  startedAt?: string | number;
  terminatedAt?: string | number;
  stateReason?: string;
}

/** An AWS error answer: `type` is the exception name (ServiceQuotaExceededException, ...). */
export class CloudApiError extends Error {
  constructor(
    readonly status: number,
    readonly type: string,
    message: string,
  ) {
    super(`${type} (${status}): ${message}`);
    this.name = "CloudApiError";
  }
}

/** Errors that say "not here, not now": the next region may take the runner. */
const FAILOVER_TYPES = new Set([
  "ServiceQuotaExceededException",
  "InsufficientCapacityException",
  "ThrottlingException",
  "TooManyRequestsException",
  "ServiceException",
  "InternalServerException",
]);

export function failsOver(error: unknown): boolean {
  if (error instanceof CloudApiError) return FAILOVER_TYPES.has(error.type) || error.status >= 500 || error.status === 429;
  // A network failure reaching the region's endpoint.
  return error instanceof TypeError;
}

export interface RunnerClient {
  run(region: string, input: RunRunnerInput): Promise<RunnerInstance>;
  get(region: string, id: string): Promise<RunnerInstance | null>;
  terminate(region: string, id: string): Promise<void>;
  authToken(region: string, id: string, port: number, minutes: number): Promise<string>;
}

export type Fetch = (request: Request) => Promise<Response>;

/**
 * One signed REST-JSON call to the cloud API in `region` (`path` after the API version); an error
 * answer throws CloudApiError. Shared by the run client here and the image builder (images.ts).
 */
export async function cloudApiCall<T>(
  credentials: AwsCredentials,
  fetcher: Fetch,
  region: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  const signer = new AwsV4Signer({
    method,
    url: `${apiBase(region)}${path}`,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    service: WIRE.service,
    region,
    accessKeyId: credentials.accessKeyId,
    secretAccessKey: credentials.secretAccessKey,
    sessionToken: credentials.sessionToken,
  });
  const signed = await signer.sign();
  const response = await fetcher(new Request(signed.url, { method: signed.method, headers: signed.headers, body: signed.body }));
  const text = await response.text();
  if (!response.ok) throw apiError(response, text);
  return (text ? JSON.parse(text) : {}) as T;
}

type WireInstance = Omit<RunnerInstance, "id"> & Record<string, unknown>;

function fromWire(raw: WireInstance): RunnerInstance {
  const { [WIRE.idField]: id, ...rest } = raw;
  return { ...(rest as Omit<RunnerInstance, "id">), id: typeof id === "string" ? id : "" };
}

export function runnerClient(credentials: AwsCredentials, fetcher: Fetch = (r) => fetch(r)): RunnerClient {
  const call = <T>(region: string, method: string, path: string, body?: unknown) => cloudApiCall<T>(credentials, fetcher, region, method, path, body);
  const path = (id: string) => `${WIRE.instances}/${encodeURIComponent(id)}`;
  const gone = (error: unknown) => error instanceof CloudApiError && (error.type === "ResourceNotFoundException" || error.status === 404);
  return {
    async run(region, input) {
      const r = fromWire(await call<WireInstance>(region, "POST", WIRE.instances, input));
      if (!r.id) throw new Error("the run request answered without an id");
      return r;
    },
    async get(region, id) {
      try {
        return fromWire(await call<WireInstance>(region, "GET", path(id)));
      } catch (error) {
        if (gone(error)) return null;
        throw error;
      }
    },
    async terminate(region, id) {
      try {
        await call(region, "DELETE", path(id));
      } catch (error) {
        if (!gone(error)) throw error;
      }
    },
    async authToken(region, id, port, minutes) {
      const r = await call<{ authToken?: Record<string, string> }>(region, "POST", `${path(id)}/auth-token`, {
        expirationInMinutes: minutes,
        allowedPorts: [{ port }],
      });
      const token = r.authToken?.["X-aws-proxy-auth"];
      if (!token) throw new Error("the auth token request answered without a token");
      return token;
    },
  };
}

/** AWS REST-JSON errors name their type in x-amzn-ErrorType ("Type:uri") or the body's __type / code. */
export function apiError(response: Response, text: string): CloudApiError {
  let body: { __type?: string; code?: string; Code?: string; message?: string; Message?: string } = {};
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    // Not JSON: the type comes from the header or the status.
  }
  const raw = response.headers.get("x-amzn-ErrorType") ?? body.__type ?? body.code ?? body.Code ?? `HTTP${response.status}`;
  const type = raw.split(":")[0]!.split("#").pop()!;
  return new CloudApiError(response.status, type, (body.message ?? body.Message ?? text).slice(0, 300));
}
