// The built-in services a session can ask a connection for, and what people call them.

import { plainName } from './plain-name.js';

export const SERVICE_NAMES = { linear: 'Linear', gmail: 'Gmail', calendar: 'Google Calendar', drive: 'Google Drive', sheets: 'Google Sheets' } as const;
export type ServiceKey = keyof typeof SERVICE_NAMES;

/**
 * The built-in service that `wanted` names, by its key or by what people call it, read as any other name is
 * (`plainName`). Asked first: a connector called the same is reached by its id alone.
 */
export function serviceCalled(wanted: string): ServiceKey | null {
  const name = plainName(wanted).toLowerCase();
  return (Object.keys(SERVICE_NAMES) as ServiceKey[]).find((key) => name === key || name === SERVICE_NAMES[key].toLowerCase()) ?? null;
}
