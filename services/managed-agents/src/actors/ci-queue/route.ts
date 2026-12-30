// The CI routing rule (work 168, "Billing blocks fail the job"), as a pure decision:
//
//   1. Not Max, or CI off: fail at once (an upgrade or settings link).
//   2. A free slot on the organization's computer: assign. 4 units are guaranteed; up to 8 burst, and
//      the host is the judge of a burst (oc-ci answers `full` when ci.slice lacks the memory).
//   3. Otherwise overflow, when it is on and allowed (PR 5). While the computer prepares its first
//      golden (`preparing`), overflow is free, and taken whether the organization turned it on or not.
//   (0. Computers off for CI, CI_ON_COMPUTERS=off: every job goes to overflow, free, whether the
//      organization turned overflow on or not; the computer is never asked.)
//   4. Otherwise wait, up to WAIT_MS from when the job was queued, waking the computer included; then fail.
//
// Invariants:
// - A job is never failed while the rule could still run it before its deadline, except for (1).
// - The decision reads only its input: no clock, no I/O.

import type { CalvinCiSize } from "../../host-protocol/frames.js";

/** Slot units guaranteed on the computer, and the burst ceiling (work 168 overcommit). */
export const GUARANTEED_UNITS = 4;
export const BURST_UNITS = 8;
/**
 * How long a job waits for a slot, from its `queued` webhook (10 minutes: Mohamed, 2026-12-11).
 * A computer waking up counts against it: the deadline is fixed when the job is queued.
 */
export const WAIT_MS = 10 * 60_000;
const WAIT_MINUTES = WAIT_MS / 60_000;
/** Slot units of each size: 2x8 is one slot (calvin src/ci-protocol.ts CI_SIZES). */
export const SIZE_UNITS: Record<CalvinCiSize, number> = { "2x8": 1, "4x16": 2, "8x32": 4 };

export type FailCode = "not_max" | "ci_disabled" | "plan_unknown" | "no_slot" | "personal_account" | "public_repository";

export type Eligibility =
  | { kind: "eligible"; overflow: boolean }
  | { kind: "ineligible"; code: Extract<FailCode, "not_max" | "ci_disabled"> }
  /** Billing did not answer: the job waits for it, up to its deadline. */
  | { kind: "unknown" };

/**
 * The computer as the queue sees it (ComputerRpc.ciPrepare). `preparing`: its oc-ci has no golden yet
 * (CI just turned on), within the router's WARMUP_FREE_MS; past it, the router sees it `unavailable`.
 */
export type ComputerView =
  | { state: "ready" }
  | { state: "waking" }
  | { state: "asleep" }
  | { state: "unavailable"; reason: string }
  | { state: "preparing"; reason: string }
  /** CI runs on no computer (CI_ON_COMPUTERS=off): overflow takes every job, free. */
  | { state: "off" };

export interface RouteInput {
  eligibility: Eligibility;
  computer: ComputerView;
  /** The job's units, and the units its organization's assigned and running jobs hold. */
  units: number;
  usedUnits: number;
  /** oc-ci refused an assign as `full` in this pass: no burst room now. */
  hostFull: boolean;
  /** Overflow was asked in this pass and could not take the job, and why. */
  overflowRefused?: string;
  now: number;
  deadline: number;
}

export type Route =
  | { action: "assign"; burst: boolean }
  /** `free`: no billing admission, no usage (the computer is preparing). */
  | { action: "overflow"; free?: true }
  | { action: "wait"; why: string }
  | { action: "fail"; code: FailCode; detail?: string };

export function route(i: RouteInput): Route {
  if (i.eligibility.kind === "ineligible") return { action: "fail", code: i.eligibility.code };
  const late = i.now >= i.deadline;
  if (i.eligibility.kind === "unknown") return late ? { action: "fail", code: "plan_unknown" } : { action: "wait", why: "confirming the plan" };
  const fits = i.usedUnits + i.units <= BURST_UNITS;
  if (i.computer.state === "ready" && fits && !i.hostFull) return { action: "assign", burst: i.usedUnits + i.units > GUARANTEED_UNITS };
  // Free overflow, taken whether the organization turned it on or not: the computer preparing its first golden, or CI off on computers.
  const free = i.computer.state === "preparing" || i.computer.state === "off";
  if ((i.eligibility.overflow || free) && i.overflowRefused === undefined) return free ? { action: "overflow", free: true } : { action: "overflow" };
  const why =
    i.computer.state === "unavailable" || i.computer.state === "preparing"
      ? i.computer.reason
      : i.computer.state === "off"
        ? "overflow did not take it"
        : i.computer.state !== "ready"
        ? "the computer is waking"
        : "every slot is taken";
  if (!late) return { action: "wait", why };
  return { action: "fail", code: "no_slot", detail: i.overflowRefused ?? why };
}

/** The organization's eligibility from its CI settings and its plan (resolvePlan). Not Max fails first: its link is the upgrade. */
export function eligibilityOf(ci: { enabled: boolean; overflow: boolean }, plan: { known: boolean; usagePlan: string | null }): Eligibility {
  if (plan.known && plan.usagePlan !== "max") return { kind: "ineligible", code: "not_max" };
  if (!ci.enabled) return { kind: "ineligible", code: "ci_disabled" };
  if (!plan.known) return { kind: "unknown" };
  return { kind: "eligible", overflow: ci.overflow };
}

export interface FailMessage {
  /** The check run's title, and the reject runner's first line. */
  title: string;
  text: string;
  link: string;
}

/** Why a job failed, in words, with where to fix it. `appUrl`: the dashboard's origin. */
export function failMessage(code: FailCode, appUrl: string, detail?: string): FailMessage {
  const app = appUrl.replace(/\/+$/, "");
  switch (code) {
    case "not_max":
      return { title: "OpenComputer CI needs the Max plan", text: "Runners on your computer come with Max. Upgrade to run this job.", link: `${app}/billing` };
    case "ci_disabled":
      return { title: "OpenComputer CI is off", text: "An admin turns on CI runners on the CI page.", link: `${app}/ci` };
    case "plan_unknown":
      return { title: "OpenComputer could not confirm your plan", text: `Billing did not answer for ${WAIT_MINUTES} minutes. Re-run the job.`, link: `${app}/billing` };
    case "personal_account":
      return { title: "OpenComputer CI needs a GitHub organization", text: "Runners register with an organization. Install the GitHub App on an organization.", link: `${app}/ci` };
    case "public_repository":
      return { title: "OpenComputer CI runs private repositories only", text: "A public repository's pull requests would run strangers' code on your computer.", link: `${app}/ci` };
    case "no_slot":
      return {
        title: `No OpenComputer CI slot was free for ${WAIT_MINUTES} minutes`,
        text: `${detail ? `${capitalize(detail)}. ` : ""}Turn on overflow, add credits, or raise the overflow cap.`,
        link: `${app}/ci#overflow`,
      };
  }
}

const capitalize = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** A fail code as the dashboard names it (web lib/ci.ts CI_REASONS); codes it has no words for pass as they are. */
export function dashboardCode(code: FailCode): string {
  return code === "not_max" ? "plan_required" : code;
}

/** The reject runner's message: the reason and the link, printable ASCII, within calvin's MAX_REJECT_MESSAGE. */
export function rejectText(m: FailMessage): string {
  return `${m.title}. ${m.text} ${m.link}`.replace(/[^\x20-\x7e]/g, " ").slice(0, 1_000);
}
