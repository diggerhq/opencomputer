import { reset } from "cloudflare:test";
import { afterAll } from "vitest";

/**
 * A file's objects go when its tests end. Left alone they go on (alarms, calls to each other), and
 * each call asks vitest for the Worker's module: one that asks while vitest closes is rejected, and
 * a run whose tests all passed fails with `Closing rpc while "resolve" was pending`.
 */
afterAll(() => reset());
