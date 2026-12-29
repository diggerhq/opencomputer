/** A connection's service as people know it. */
export function serviceName(service: string): string {
  return { linear: "Linear", gmail: "Gmail", calendar: "Google Calendar", drive: "Google Drive", sheets: "Google Sheets" }[service] ?? service;
}
