import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { fileURLToPath, URL } from "node:url";

import { describe, expect, it } from "vitest";

import type { OverflowJob } from "../src/ci-overflow/contract.js";
import {
  ciImageBuilderConfig,
  compareVersions,
  imageInput,
  reconcileCiImages,
  s3ObjectUrl,
  selectImageVersion,
  type CiImageBuilderConfig,
  type CiImageRow,
  type CiImageStore,
} from "../src/ci-overflow/images.js";
import { CloudRunnerOverflow, type CloudRunnerOverflowDeps } from "../src/ci-overflow/launcher.js";
import { apiBase, imageArnFor, WIRE, type RunnerClient, type RunRunnerInput } from "../src/ci-overflow/provider.js";
import { CI_RUNNER_FILES } from "../src/ci-overflow/runner-files.generated.js";
import { contentHash, crc32, storedZip, type ZipFile } from "../src/ci-overflow/zip.js";

const RUNNER_DIR = fileURLToPath(new URL("../../../computer/offload/ci-runner/", import.meta.url));
const ROLE = "arn:aws:iam::111122223333:role/oc-ci-image-build";
const BASE = `arn:aws:${WIRE.service}:us-east-1::managed-${WIRE.imageResource}:al2023`;

const files: ZipFile[] = [
  { name: "Dockerfile", mode: 0o644, text: "FROM ubuntu:24.04\n" },
  { name: "entrypoint.sh", mode: 0o755, text: "#!/bin/sh\necho hi\n" },
  { name: "agent.mjs", mode: 0o644, text: "console.log('é');\n" },
];

const config: CiImageBuilderConfig = {
  accountId: "111122223333",
  partition: "aws",
  regions: ["us-east-1", "us-west-2"],
  imagePrefix: "oc-ci-runner",
  credentials: { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "SECRET-KEY-EXAMPLE" },
  buildRoleArn: ROLE,
  bucket: "oc-ci-images-{region}",
};

/** Reads the zip's entries back from its central directory, checking each local header's CRC. */
function readZip(zip: Uint8Array): { name: string; mode: number; text: string }[] {
  const v = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  const end = zip.length - 22;
  expect(v.getUint32(end, true)).toBe(0x06054b50);
  const count = v.getUint16(end + 10, true);
  let at = v.getUint32(end + 16, true);
  const out = [];
  for (let i = 0; i < count; i++) {
    expect(v.getUint32(at, true)).toBe(0x02014b50);
    const crc = v.getUint32(at + 16, true);
    const size = v.getUint32(at + 24, true);
    const nameLen = v.getUint16(at + 28, true);
    const mode = v.getUint32(at + 38, true) >>> 16;
    const local = v.getUint32(at + 42, true);
    const name = new TextDecoder().decode(zip.subarray(at + 46, at + 46 + nameLen));
    expect(v.getUint32(local, true)).toBe(0x04034b50);
    const dataAt = local + 30 + v.getUint16(local + 26, true);
    const data = zip.subarray(dataAt, dataAt + size);
    expect(crc32(data)).toBe(crc);
    out.push({ name, mode: mode & 0o7777, text: new TextDecoder().decode(data) });
    at += 46 + nameLen;
  }
  return out;
}

describe("the runner zip and its hash", () => {
  it("computes the standard CRC-32", () => {
    expect(crc32(new TextEncoder().encode("123456789"))).toBe(0xcbf43926);
    expect(crc32(new Uint8Array())).toBe(0);
  });

  it("makes the same bytes for the same files, with their names, modes and contents", () => {
    const a = storedZip(files);
    expect(storedZip(files)).toEqual(a);
    expect(readZip(a)).toEqual(files);
    expect(storedZip([{ ...files[0]!, text: "FROM ubuntu:22.04\n" }, ...files.slice(1)])).not.toEqual(a);
  });

  it("hashes like build-ci-runner-image.sh: sha256 of the files concatenated, first 16 hex", async () => {
    const want = createHash("sha256").update(files.map((f) => f.text).join("")).digest("hex").slice(0, 16);
    expect(await contentHash(files)).toBe(want);
  });

  it("embeds computer/offload/ci-runner as it is (run npm run gen:ci-runner-files when this fails)", async () => {
    const names = ["Dockerfile", "entrypoint.sh", "agent.mjs"];
    expect(CI_RUNNER_FILES.map((f) => f.name)).toEqual(names);
    const onDisk = names.map((name) => readFileSync(RUNNER_DIR + name));
    for (const [i, f] of CI_RUNNER_FILES.entries()) {
      expect(f.text).toBe(onDisk[i]!.toString("utf8"));
      expect(f.mode).toBe(statSync(RUNNER_DIR + f.name).mode & 0o111 ? 0o755 : 0o644);
    }
    // `cat Dockerfile entrypoint.sh agent.mjs | sha256sum | cut -c1-16`
    expect(await contentHash(CI_RUNNER_FILES)).toBe(createHash("sha256").update(Buffer.concat(onDisk)).digest("hex").slice(0, 16));
    expect(readZip(storedZip(CI_RUNNER_FILES)).find((f) => f.name === "entrypoint.sh")?.mode).toBe(0o755);
  });
});

describe("builder config", () => {
  const env = {
    CI_OVERFLOW_AWS_ACCOUNT_ID: "111122223333",
    CI_OVERFLOW_REGIONS: "us-east-1, us-west-2",
    CI_IMAGE_BUILDER_AWS_ACCESS_KEY_ID: "AKID",
    CI_IMAGE_BUILDER_AWS_SECRET_ACCESS_KEY: "SECRET",
    CI_IMAGE_BUILD_ROLE_ARN: ROLE,
    CI_IMAGE_BUCKET: "oc-ci-images-{region}",
  };

  it("reads the builder's own credentials and the launcher's regions and prefix", () => {
    expect(ciImageBuilderConfig(env)).toEqual({
      accountId: "111122223333",
      partition: "aws",
      regions: ["us-east-1", "us-west-2"],
      imagePrefix: "oc-ci-runner",
      credentials: { accessKeyId: "AKID", secretAccessKey: "SECRET", sessionToken: undefined },
      buildRoleArn: ROLE,
      bucket: "oc-ci-images-{region}",
    });
    expect(ciImageBuilderConfig({ ...env, CI_OVERFLOW_AWS_ACCESS_KEY_ID: "RUN-ONLY", CI_IMAGE_BUILDER_AWS_ACCESS_KEY_ID: "" })).toBeNull();
    expect(ciImageBuilderConfig({ ...env, CI_IMAGE_BUCKET: undefined })).toBeNull();
    expect(ciImageBuilderConfig({ ...env, CI_IMAGE_BUILD_ROLE_ARN: "role/x" })).toBeNull();
  });

  it("orders versions like sort -V and addresses buckets with dots by path", () => {
    expect(["10", "2", "1.10", "1.9"].sort(compareVersions)).toEqual(["1.9", "1.10", "2", "10"]);
    expect(s3ObjectUrl("b-1", "us-east-1", "ci-runner/x.zip")).toBe("https://b-1.s3.us-east-1.amazonaws.com/ci-runner/x.zip");
    expect(s3ObjectUrl("b.1", "us-east-1", "k")).toBe("https://s3.us-east-1.amazonaws.com/b.1/k");
  });
});

function memoryStore(rows: CiImageRow[] = []): CiImageStore & { rows: CiImageRow[] } {
  return {
    rows,
    async list() {
      return [...rows];
    },
    async get(region, tier) {
      return rows.find((r) => r.region === region && r.tier === tier) ?? null;
    },
    async put(row) {
      const i = rows.findIndex((r) => r.region === row.region && r.tier === row.tier);
      if (i >= 0) rows[i] = { ...row };
      else rows.push({ ...row });
    },
  };
}

interface Sent {
  method: string;
  url: string;
  auth: string | null;
  body: string;
}

/** A fake AWS: answers by `METHOD path` (path without the API version and query). */
function fakeAws(answers: Record<string, (body: string) => Response>) {
  const sent: Sent[] = [];
  const fetcher = async (request: Request) => {
    const body = request.method === "GET" ? "" : request.url.includes(".s3.") ? `<${(await request.arrayBuffer()).byteLength} bytes>` : await request.text();
    sent.push({ method: request.method, url: request.url, auth: request.headers.get("authorization"), body });
    const url = new URL(request.url);
    const key = url.host.includes(".s3.") ? `${request.method} s3://${url.host.split(".s3.")[0]}${url.pathname}` : `${request.method} ${decodeURIComponent(url.pathname.replace(`/${WIRE.apiVersion}`, ""))}`;
    const answer = answers[key];
    if (!answer) return new Response(JSON.stringify({ message: `no fake for ${key}` }), { status: 404, headers: { "x-amzn-ErrorType": "ResourceNotFoundException" } });
    return answer(body);
  };
  return { sent, fetcher };
}

const ok = (value: unknown) => () => new Response(JSON.stringify(value), { status: 200 });
const one = { ...config, regions: ["us-east-1"] };
const IDENT = imageArnFor("aws", "us-east-1", "111122223333", "oc-ci-runner-8g");
const baseAnswers = {
  "PUT s3://oc-ci-images-us-east-1/ci-runner/HASH.zip": () => new Response("", { status: 200 }),
  [`GET ${WIRE.managedImages}`]: ok({ items: [{ imageArn: BASE }] }),
  [`GET ${WIRE.managedImages}/${BASE}/versions`]: ok({
    items: [
      { imageVersion: "9", status: "AVAILABLE", supportedCpuConfigurations: [{ architecture: "X86_64" }] },
      { imageVersion: "10", status: "AVAILABLE", supportedCpuConfigurations: [{ architecture: "X86_64" }] },
      { imageVersion: "11", status: "AVAILABLE", supportedCpuConfigurations: [{ architecture: "ARM64" }] },
      { imageVersion: "12", status: "DEPRECATED", supportedCpuConfigurations: [{ architecture: "X86_64" }] },
    ],
  }),
};

async function answersFor(hash: string, extra: Record<string, (body: string) => Response>) {
  const a: Record<string, (body: string) => Response> = {};
  for (const [k, v] of Object.entries(baseAnswers)) a[k.replace("HASH", hash)] = v;
  return { ...a, ...extra };
}

describe("reconcileCiImages", () => {
  it("uploads the zip and creates the image with the script's request, then records the build until it succeeds", async () => {
    const hash = await contentHash(files);
    const uri = `s3://oc-ci-images-us-east-1/ci-runner/${hash}.zip`;
    const store = memoryStore();
    const aws = fakeAws(
      await answersFor(hash, {
        [`POST ${WIRE.images}`]: () => new Response(JSON.stringify({ imageArn: IDENT, imageVersion: "1" }), { status: 201 }),
      }),
    );
    const out = await reconcileCiImages({ config: one, store, files, fetcher: aws.fetcher, now: () => 5 });
    expect(out).toEqual({ hash, images: [{ region: "us-east-1", tier: "8g", action: "started", version: "1" }] });

    const put = aws.sent.find((s) => s.method === "PUT")!;
    expect(put.url).toBe(`https://oc-ci-images-us-east-1.s3.us-east-1.amazonaws.com/ci-runner/${hash}.zip`);
    expect(put.auth).toMatch(/^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/us-east-1\/s3\/aws4_request/);
    expect(put.body).toBe(`<${storedZip(files).byteLength} bytes>`);

    const create = aws.sent.find((s) => s.method === "POST")!;
    expect(create.url).toBe(`${apiBase("us-east-1")}${WIRE.images}`);
    expect(create.auth).toContain(`/us-east-1/${WIRE.service}/aws4_request`);
    const token = createHash("sha256").update(`${ROLE}|${BASE}|10|${uri}`).digest("hex").slice(0, 12);
    expect(JSON.parse(create.body)).toEqual({
      name: "oc-ci-runner-8g",
      baseImageArn: BASE,
      baseImageVersion: "10",
      buildRoleArn: ROLE,
      description: `OpenComputer CI overflow runner, tier 8g (8192 MiB), ${hash}`,
      codeArtifact: { uri },
      cpuConfigurations: [{ architecture: "X86_64" }],
      resources: [{ minimumMemoryInMiB: 8192 }],
      additionalOsCapabilities: ["ALL"],
      clientToken: `oc-ci-8g-${hash}-${token}`,
      tags: { "opencomputer:ci-overflow": hash },
    });
    expect(store.rows).toEqual([
      { region: "us-east-1", tier: "8g", hash, imageArn: IDENT, imageVersion: "1", state: "PENDING", reason: null, activeVersion: null, activeHash: null, updatedAtMs: 5 },
    ]);
    expect(JSON.stringify(aws.sent)).not.toContain("SECRET-KEY-EXAMPLE");

    // Next pass: polls the build, which succeeded; it becomes the version in service.
    const poll = fakeAws({ [`GET ${WIRE.images}/${IDENT}/versions/1`]: ok({ imageVersion: "1", state: "SUCCESSFUL" }) });
    expect((await reconcileCiImages({ config: one, store, files, fetcher: poll.fetcher, now: () => 6 })).images[0]).toMatchObject({ action: "built", version: "1" });
    expect(poll.sent.map((s) => s.method)).toEqual(["GET"]);
    expect(store.rows[0]).toMatchObject({ state: "SUCCESSFUL", activeVersion: "1", activeHash: hash });

    // Unchanged files: no AWS call at all.
    const idle = fakeAws({});
    expect((await reconcileCiImages({ config: one, store, files, fetcher: idle.fetcher })).images[0]).toMatchObject({ action: "unchanged" });
    expect(idle.sent).toEqual([]);
  });

  it("adds a version when the files change, keeping the old one in service until the new one builds", async () => {
    const changed = [{ ...files[0]!, text: "FROM ubuntu:24.04\nRUN true\n" }, ...files.slice(1)];
    const hash = await contentHash(changed);
    const store = memoryStore([
      { region: "us-east-1", tier: "8g", hash: "oldhash", imageArn: IDENT, imageVersion: "1", state: "SUCCESSFUL", reason: null, activeVersion: "1", activeHash: "oldhash", updatedAtMs: 1 },
    ]);
    const aws = fakeAws(
      await answersFor(hash, {
        [`GET ${WIRE.images}/${IDENT}`]: ok({ imageArn: IDENT }),
        [`GET ${WIRE.images}/${IDENT}/versions`]: ok({ items: [{ imageVersion: "1", state: "SUCCESSFUL", codeArtifact: { uri: "s3://oc-ci-images-us-east-1/ci-runner/oldhash.zip" } }] }),
        [`PUT ${WIRE.images}/${IDENT}`]: () => new Response(JSON.stringify({ imageArn: IDENT, imageVersion: "2" }), { status: 200 }),
      }),
    );
    const out = await reconcileCiImages({ config: one, store, files: changed, fetcher: aws.fetcher, now: () => 7 });
    expect(out.images[0]).toMatchObject({ action: "started", version: "2" });
    const update = JSON.parse(aws.sent.find((s) => s.method === "PUT" && s.url.startsWith(apiBase("us-east-1")))!.body);
    expect(update).toEqual(await imageInput(config, "8g", hash, { arn: BASE, version: "10" }, `s3://oc-ci-images-us-east-1/ci-runner/${hash}.zip`));
    expect(update.name).toBeUndefined();
    expect(store.rows[0]).toMatchObject({ hash, imageVersion: "2", state: "PENDING", activeVersion: "1", activeHash: "oldhash" });
    expect(await selectImageVersion(undefined, store, "us-east-1", "8g", IDENT)).toBe("1");
  });

  it("reuses a version already built from the same zip (the script or an earlier pass)", async () => {
    const hash = await contentHash(files);
    const uri = `s3://oc-ci-images-us-east-1/ci-runner/${hash}.zip`;
    const store = memoryStore();
    const aws = fakeAws(
      await answersFor(hash, {
        [`GET ${WIRE.images}/${IDENT}`]: ok({ imageArn: IDENT }),
        [`GET ${WIRE.images}/${IDENT}/versions`]: ok({
          items: [
            { imageVersion: "3", state: "FAILED", codeArtifact: { uri } },
            { imageVersion: "4", state: "SUCCESSFUL", codeArtifact: { uri } },
          ],
        }),
      }),
    );
    expect((await reconcileCiImages({ config: one, store, files, fetcher: aws.fetcher, now: () => 8 })).images[0]).toMatchObject({ action: "reused", version: "4" });
    expect(aws.sent.some((s) => s.url.startsWith(apiBase("us-east-1")) && s.method !== "GET")).toBe(false);
    expect(store.rows[0]).toMatchObject({ imageVersion: "4", state: "SUCCESSFUL", activeVersion: "4" });
  });

  it("leaves a FAILED build of the same files alone until forced, then retries with a new clientToken", async () => {
    const hash = await contentHash(files);
    const failed: CiImageRow = { region: "us-east-1", tier: "8g", hash, imageArn: IDENT, imageVersion: "5", state: "FAILED", reason: "docker build failed", activeVersion: "4", activeHash: "older", updatedAtMs: 1 };
    const store = memoryStore([failed]);
    const idle = fakeAws({});
    expect((await reconcileCiImages({ config: one, store, files, fetcher: idle.fetcher })).images[0]).toMatchObject({ action: "failed", reason: "docker build failed" });
    expect(idle.sent).toEqual([]);

    const aws = fakeAws(
      await answersFor(hash, {
        [`GET ${WIRE.images}/${IDENT}`]: ok({ imageArn: IDENT }),
        [`PUT ${WIRE.images}/${IDENT}`]: () => new Response(JSON.stringify({ imageArn: IDENT, imageVersion: "6" }), { status: 200 }),
      }),
    );
    const out = await reconcileCiImages({ config: one, store, files, fetcher: aws.fetcher, now: () => 9 }, { force: true });
    expect(out.images[0]).toMatchObject({ action: "started", version: "6" });
    const body = JSON.parse(aws.sent.find((s) => s.method === "PUT" && s.url.startsWith(apiBase("us-east-1")))!.body);
    const first = await imageInput(config, "8g", hash, { arn: BASE, version: "10" }, `s3://oc-ci-images-us-east-1/ci-runner/${hash}.zip`);
    expect(body.clientToken).not.toBe(first.clientToken);
    expect(store.rows[0]).toMatchObject({ imageVersion: "6", state: "PENDING", activeVersion: "4" });
  });

  it("records one region's error and goes on to the next", async () => {
    const hash = await contentHash(files);
    const store = memoryStore();
    const aws = fakeAws({
      ...(await answersFor(hash, {})),
      [`PUT s3://oc-ci-images-us-east-1/ci-runner/${hash}.zip`]: () => new Response("<Error><Code>AccessDenied</Code></Error>", { status: 403 }),
      [`PUT s3://oc-ci-images-us-west-2/ci-runner/${hash}.zip`]: () => new Response("", { status: 200 }),
      [`POST ${WIRE.images}`]: () => new Response(JSON.stringify({ imageVersion: "1" }), { status: 201 }),
    });
    const out = await reconcileCiImages({ config, store, files, fetcher: aws.fetcher, now: () => 1 });
    expect(out.images).toEqual([
      { region: "us-east-1", tier: "8g", action: "error", reason: "S3 refused the build zip (AccessDenied, 403)" },
      { region: "us-west-2", tier: "8g", action: "started", version: "1" },
    ]);
    expect(store.rows.map((r) => r.region)).toEqual(["us-west-2"]);
    expect(store.rows[0]!.imageArn).toBe(imageArnFor("aws", "us-west-2", "111122223333", "oc-ci-runner-8g"));
  });
});

describe("the version the launcher runs", () => {
  const row: CiImageRow = { region: "us-east-1", tier: "8g", hash: "h", imageArn: IDENT, imageVersion: "3", state: "PENDING", reason: null, activeVersion: "2", activeHash: "g", updatedAtMs: 1 };

  it("is the override, else the stored SUCCESSFUL version of this image, else none", async () => {
    const store = memoryStore([row]);
    expect(await selectImageVersion("7", store, "us-east-1", "8g", IDENT)).toBe("7");
    expect(await selectImageVersion(undefined, store, "us-east-1", "8g", IDENT)).toBe("2");
    expect(await selectImageVersion(undefined, store, "us-west-2", "8g", IDENT)).toBeUndefined();
    expect(await selectImageVersion(undefined, store, "us-east-1", "8g", IDENT.replace("oc-ci-runner", "other"))).toBeUndefined();
    expect(await selectImageVersion(undefined, memoryStore([{ ...row, activeVersion: null }]), "us-east-1", "8g", IDENT)).toBeUndefined();
    expect(await selectImageVersion(undefined, null, "us-east-1", "8g", IDENT)).toBeUndefined();
  });

  const job: OverflowJob = { accountId: "org-1", org: "acme", installationId: "42", jobId: 9001, name: "oc-ovf-9001-abc123", size: "4x16", labels: ["opencomputer-4cpu"], capUsd: 50 };

  async function launchWith(overrides: Partial<CloudRunnerOverflowDeps>): Promise<{ inputs: RunRunnerInput[]; asked: string[] }> {
    const inputs: RunRunnerInput[] = [];
    const asked: string[] = [];
    const cloud: RunnerClient = {
      async run(_region, input) {
        inputs.push(input);
        return { id: "vm-1", state: "RUNNING", endpoint: "vm.example" };
      },
      get: async (_r, id) => ({ id: id, state: "RUNNING", endpoint: "vm.example" }),
      terminate: async () => {},
      authToken: async () => "proxy-token",
    };
    const deps: CloudRunnerOverflowDeps = {
      config: { accountId: "111122223333", regions: ["us-east-1"], imagePrefix: "oc-ci-runner" },
      cloud,
      admission: async () => ({ allowed: true, reason: null }),
      jitRunner: async () => ({ runnerId: 1, encodedJitConfig: "jit" }),
      removeRunner: async () => {},
      usage: async () => {},
      agentFetch: (async () => new Response("{}")) as unknown as typeof fetch,
      sleep: async () => {},
      imageVersion: async (region, tier, arn) => {
        asked.push(`${region} ${tier} ${arn}`);
        return "2";
      },
      ...overrides,
    };
    expect((await new CloudRunnerOverflow(deps).launch(job)).outcome).toBe("launched");
    return { inputs, asked };
  }

  it("runs the stored version, the env override over it, and the latest when the store fails", async () => {
    const stored = await launchWith({});
    expect(stored.asked).toEqual([`us-east-1 8g ${IDENT}`]);
    expect(stored.inputs[0]).toMatchObject({ imageIdentifier: IDENT, imageVersion: "2" });

    const pinned = await launchWith({ config: { accountId: "111122223333", regions: ["us-east-1"], imagePrefix: "oc-ci-runner", imageVersion: "9" } });
    expect(pinned.asked).toEqual([]);
    expect(pinned.inputs[0]!.imageVersion).toBe("9");

    const broken = await launchWith({ imageVersion: async () => Promise.reject(new Error("D1 down")) });
    expect(broken.inputs[0]).not.toHaveProperty("imageVersion");
  });
});
