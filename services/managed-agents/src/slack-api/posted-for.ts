/**
 * What a post by an agent into another session's thread begins with. It reaches that session as its owner's message, so
 * these words are what tells that the owner did not write it (org/links.ts).
 */
export const POSTED_FOR = "Posted here for";
export const POSTED_BY = " by the session in ";

/** Whether a message holds such a post. */
export const isPostedFor = (text: string): boolean => text.includes(POSTED_FOR) && text.includes(POSTED_BY);
