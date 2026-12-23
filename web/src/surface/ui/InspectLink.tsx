// The slot for Inspect (its own lane, branch things-inspect): a link to the thread's raw events,
// at a call or a sequence number when one is given. It draws nothing until that lane fills it in.
export interface InspectAt {
  sid: string
  call?: string | null
  seq?: number | null
}

export function InspectLink(at: InspectAt): null {
  void at
  return null
}
