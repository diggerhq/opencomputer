export interface PublicOriginEnv {
  /** The public origin the browser and Slack see (https://app.opencomputer.dev). */
  COMPUTER_PUBLIC_ORIGIN?: string;
  /** The public edge. */
  OPENCOMPUTER_APP_URL?: string;
}

/** Where the dashboard is, with no slash at its end. */
export const publicOrigin = (env: PublicOriginEnv): string =>
  (env.COMPUTER_PUBLIC_ORIGIN || env.OPENCOMPUTER_APP_URL || "https://app.opencomputer.dev").replace(/\/+$/, "");
