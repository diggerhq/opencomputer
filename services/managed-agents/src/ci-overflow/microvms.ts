// Lambda MicroVMs over REST with SigV4 (aws4fetch), for CI overflow (work 168 PR 5). The call
// shapes are the ones computer/src/offload/aws.ts sends through the SDK
// (@aws-sdk/client-lambda-microvms): the Worker has no SDK, so this signs the same requests itself.
//
// Invariants:
// - Requests are signed for service "lambda" in the region they go to; nothing here retries on its
//   own (aws4fetch's retries are bypassed: the launcher decides, and fails over to the next region).
// - An error carries AWS's error type, so the launcher can tell quota and capacity (fail over) from
//   everything else (give up).
// - Terminate of a MicroVM that is already gone is success.

import { AwsV4Signer } from "aws4fetch";

export const API_VERSION = "2025-09-09";

export interface AwsCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}

export type MicrovmState = "PENDING" | "RUNNING" | "SUSPENDING" | "SUSPENDED" | "TERMINATING" | "TERMINATED";

export interface RunMicrovmInput {
  imageIdentifier: string;
  imageVersion?: string;
  clientToken: string;
  maximumDurationInSeconds: number;
  idlePolicy: { maxIdleDurationSeconds: number; suspendedDurationSeconds: number; autoResumeEnabled: boolean };
  logging?: { disabled: Record<string, never> } | { cloudWatch: { logGroup: string } };
}

export interface Microvm {
  microvmId: string;
  state?: MicrovmState;
  endpoint?: string;
  startedAt?: string | number;
  terminatedAt?: string | number;
  stateReason?: string;
}

/** An AWS error answer: `type` is the exception name (ServiceQuotaExceededException, ...). */
export class MicrovmApiError extends Error {
  constructor(
    readonly status: number,
    readonly type: string,
    message: string,
  ) {
    super(`${type} (${status}): ${message}`);
    this.name = "MicrovmApiError";
  }
}

/** Errors that say "not here, not now": the next region may take the MicroVM. */
const FAILOVER_TYPES = new Set([
  "ServiceQuotaExceededException",
  "InsufficientCapacityException",
  "ThrottlingException",
  "TooManyRequestsException",
  "ServiceException",
  "InternalServerException",
]);

export function failsOver(error: unknown): boolean {
  if (error instanceof MicrovmApiError) return FAILOVER_TYPES.has(error.type) || error.status >= 500 || error.status === 429;
  // A network failure reaching the region's endpoint.
  return error instanceof TypeError;
}

export interface MicrovmsClient {
  run(region: string, input: RunMicrovmInput): Promise<Microvm>;
  get(region: string, microvmId: string): Promise<Microvm | null>;
  terminate(region: string, microvmId: string): Promise<void>;
  authToken(region: string, microvmId: string, port: number, minutes: number): Promise<string>;
}

export type Fetch = (request: Request) => Promise<Response>;

/**
 * One signed REST-JSON call to Lambda MicroVMs in `region` (`path` after the API version); an error
 * answer throws MicrovmApiError. Shared by the run client here and the image builder (images.ts).
 */
export async function lambdaMicrovmsCall<T>(
  credentials: AwsCredentials,
  fetcher: Fetch,
  region: string,
  method: string,
  path: string,
  body?: unknown,
): Promise<T> {
  const signer = new AwsV4Signer({
    method,
    url: `https://lambda.${region}.amazonaws.com/${API_VERSION}${path}`,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    service: "lambda",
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

export function microvmsClient(credentials: AwsCredentials, fetcher: Fetch = (r) => fetch(r)): MicrovmsClient {
  const call = <T>(region: string, method: string, path: string, body?: unknown) => lambdaMicrovmsCall<T>(credentials, fetcher, region, method, path, body);
  const id = (microvmId: string) => encodeURIComponent(microvmId);
  const gone = (error: unknown) => error instanceof MicrovmApiError && (error.type === "ResourceNotFoundException" || error.status === 404);
  return {
    async run(region, input) {
      const r = await call<Microvm>(region, "POST", "/microvms", input);
      if (!r.microvmId) throw new Error("RunMicrovm answered without an id");
      return r;
    },
    async get(region, microvmId) {
      try {
        return await call<Microvm>(region, "GET", `/microvms/${id(microvmId)}`);
      } catch (error) {
        if (gone(error)) return null;
        throw error;
      }
    },
    async terminate(region, microvmId) {
      try {
        await call(region, "DELETE", `/microvms/${id(microvmId)}`);
      } catch (error) {
        if (!gone(error)) throw error;
      }
    },
    async authToken(region, microvmId, port, minutes) {
      const r = await call<{ authToken?: Record<string, string> }>(region, "POST", `/microvms/${id(microvmId)}/auth-token`, {
        expirationInMinutes: minutes,
        allowedPorts: [{ port }],
      });
      const token = r.authToken?.["X-aws-proxy-auth"];
      if (!token) throw new Error("CreateMicrovmAuthToken answered without a token");
      return token;
    },
  };
}

/** AWS REST-JSON errors name their type in x-amzn-ErrorType ("Type:uri") or the body's __type / code. */
export function apiError(response: Response, text: string): MicrovmApiError {
  let body: { __type?: string; code?: string; Code?: string; message?: string; Message?: string } = {};
  try {
    body = text ? JSON.parse(text) : {};
  } catch {
    // Not JSON: the type comes from the header or the status.
  }
  const raw = response.headers.get("x-amzn-ErrorType") ?? body.__type ?? body.code ?? body.Code ?? `HTTP${response.status}`;
  const type = raw.split(":")[0]!.split("#").pop()!;
  return new MicrovmApiError(response.status, type, (body.message ?? body.Message ?? text).slice(0, 300));
}
