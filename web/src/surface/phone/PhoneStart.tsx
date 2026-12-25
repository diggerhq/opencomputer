import { useSurface } from '../hooks'
import { Composer } from '../ui/Composer'
import { BackBar } from './kit'

// A new thread from the phone (work 195): one box, no pickers. The thread opens as it starts.
export function PhoneStart() {
  const surface = useSurface()
  return (
    <div className="absolute inset-0 flex flex-col">
      <BackBar title="New thread" onBack={() => surface.back()} />
      <div className="flex-1 px-3 pt-3">
        <Composer
          draftKey="new"
          placeholder="A question, a fix, or something bigger"
          rows={3}
          className="w-full"
          // The screen is for this box.
          // eslint-disable-next-line jsx-a11y/no-autofocus
          autoFocus
          onSend={(text) => surface.start(text, { open: true, draftKey: 'new' })}
        />
      </div>
    </div>
  )
}
