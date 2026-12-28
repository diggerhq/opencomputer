// What the page and the worker both name in the device's storage (work 178).

/** One cache for each release held: its files, and when the server last confirmed it. */
export const RELEASES = 'oc-release:'
/** In a release's cache: when the server last confirmed it, in ms. */
export const CONFIRMED = '/confirmed'
/** The cache of how the last opens went. Gone once a release has started. */
export const STATE = 'oc-from-device'
/** In STATE: a page was opened from the device and has not said that it started. */
export const OPENED = '/opened'
/** In STATE: how many such pages never said so. */
export const FAILED = '/failed'
