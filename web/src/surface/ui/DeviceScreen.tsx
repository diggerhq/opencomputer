import { RemoteControl } from '@limrun/ui'

// The live device (Limrun's RemoteControl): its screen in its frame, which the
// person taps and types on. Its own chunk, loaded when a Device tab opens: the
// package carries its device frames (about 600 KB).

export default function DeviceScreen({
  url,
  token,
  onEnded,
}: {
  url: string
  token: string
  onEnded: () => void
}) {
  return (
    <RemoteControl
      url={url}
      token={token}
      showFrame
      className="h-full w-full"
      onTerminated={onEnded}
    />
  )
}
