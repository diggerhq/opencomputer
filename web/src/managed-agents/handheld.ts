// Whether this is a phone or tablet: setup's step 1 needs a terminal, so a
// handheld is offered a link to finish on a computer (AgentStep's
// PhoneHandoff). An iPad's Safari says Macintosh; it alone has a touch screen.
export function isHandheld(
  ua: string = navigator.userAgent,
  touchPoints: number = navigator.maxTouchPoints,
): boolean {
  if (/iPhone|iPad|iPod|Android/.test(ua)) return true
  return /Macintosh/.test(ua) && touchPoints > 1
}
