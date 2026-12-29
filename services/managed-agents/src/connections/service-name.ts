/** Whether what a session asks for is a connector the organization added (design 032), not a built-in service. */
export const isConnectorId = (service: string): boolean => /^cn_[0-9a-f]{32}$/.test(service);

/** A connection's service as people know it. */
export function serviceName(service: string): string {
  return { linear: "Linear", gmail: "Gmail", calendar: "Google Calendar", drive: "Google Drive", sheets: "Google Sheets" }[service] ?? service;
}
