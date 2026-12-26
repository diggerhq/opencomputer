/**
 * The off switch (work 178). Set to false and shipped, `/sw.js` becomes a
 * worker that removes what is held and then does nothing (worker-off.ts). Never
 * stop shipping the file instead: a browser that cannot fetch it keeps the
 * worker it has.
 */
export const FROM_DEVICE = true
