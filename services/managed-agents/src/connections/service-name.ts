import { SERVICE_NAMES } from "../../../../computer/contracts/service-called.js";

/** Whether what a session asks for is a connector the organization added (design 032), not a built-in service. */
export const isConnectorId = (service: string): boolean => /^cn_[0-9a-f]{32}$/.test(service);

/** A connection's service as people know it. */
export function serviceName(service: string): string {
  return (SERVICE_NAMES as Record<string, string>)[service] ?? service;
}
