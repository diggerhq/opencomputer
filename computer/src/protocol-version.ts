// The host protocol's numbers; what each number brought is told in protocol.ts.
//
// The backend's gateway side (services/managed-agents/src/host-protocol/) is a port written by hand,
// so it states its own numbers: they say what that port implements. Its tests compare them with
// these, so this file imports nothing. Raise both sides in one pull request.

export const PROTOCOL_VERSION = 8;
/** The oldest protocol this release still speaks: the gateway's welcome may say any number from here to PROTOCOL_VERSION. */
export const PROTOCOL_MIN = 6;
/** The first protocol with the CI frames (protocol-ci.ts). */
export const CI_PROTOCOL = 7;
