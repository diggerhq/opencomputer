/**
 * The first `max` UTF-16 units of a text at most, never half of a character: a cut that would fall between the two
 * units of a surrogate pair is made before the pair.
 */
export function cutText(text: string, max: number): string {
  if (text.length <= max) return text;
  const last = text.charCodeAt(max - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? max - 1 : max);
}
