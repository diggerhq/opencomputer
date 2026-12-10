import { useContext, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import type { SettingsPatch } from '@opencomputer/sdk/computer'
import { AuthContext } from '@/hooks/useAuth'
import { releasePromoAfterFirstValue } from '@/lib/promo'
import { computerQueryKey, getComputer } from '@/managed-agents/computer-api'
import { exampleAsks } from '@/managed-agents/computer-state'
import { trackSuggestionUsed } from '@/managed-agents/computer-analytics'
import { Button } from '@/components/ui/button'
import { useSurface } from '../hooks'
import { BackToList } from './BackToList'
import { Composer } from './Composer'
import { SettingsPickers } from './SettingsPickers'

// S5: one composer, no choice of kind. Nothing exists until the first message is sent.
export function StartBox() {
  const surface = useSurface()
  const orgId = useContext(AuthContext)?.user?.orgId ?? ''
  const [settings, setSettings] = useState<SettingsPatch>({})
  // The dashboard's computer status says whether GitHub is connected. The
  // desktop shell does not serve that route, and a 404 there is a console
  // error, so this query stays on the web. Until it is known, suggest work
  // that does not need a repository.
  const computer = useQuery({
    queryKey: computerQueryKey,
    queryFn: getComputer,
    enabled: surface.host.platform === 'web',
    staleTime: 30_000,
    retry: false,
  })
  const repoConnected = computer.data?.github.connected === true
  const asks = exampleAsks(repoConnected)
  return (
    <div className="bg-background animate-in fade-in-0 slide-in-from-bottom-1 absolute inset-0 z-[2] flex flex-col items-center justify-center overflow-y-auto px-10 pb-[max(12vh,env(safe-area-inset-bottom))] duration-200 max-[700px]:justify-start max-[700px]:px-4 max-[700px]:pt-4 max-[700px]:pb-8">
      <div className="absolute top-2 left-2" data-phone-only="">
        <BackToList />
      </div>
      <h2 className="mb-4 text-xl font-semibold tracking-tight">
        What do you want done?
      </h2>
      <Composer
        draftKey="new"
        placeholder="A question, a fix, or something bigger"
        rows={2}
        className="w-full max-w-150"
        // The start box is its composer: New lands in it.
        // eslint-disable-next-line jsx-a11y/no-autofocus
        autoFocus
        onSend={(text) => {
          // The deal can show once they have asked for something.
          releasePromoAfterFirstValue(orgId)
          surface.start(text, { open: true, settings })
        }}
        tools={
          <SettingsPickers
            value={settings}
            onChange={(p) => setSettings({ ...settings, ...p })}
          />
        }
      />
      <p className="text-muted-foreground mt-4 text-center text-sm">
        No need to say what kind of thing it is.
        {surface.host.hotkey && ` From any other app: ${surface.host.hotkey}.`}
      </p>
      <Button
        type="button"
        variant="ghost"
        className="mt-2 min-h-11"
        onClick={() => surface.startTrack()}
      >
        Start a track
      </Button>
      <div className="mt-4 flex w-full max-w-150 flex-col gap-2">
        {asks.map((ask) => (
          <button
            key={ask}
            type="button"
            className="border-border bg-card text-foreground hover:bg-muted focus-visible:ring-ring/50 rounded-lg border px-3 py-2.5 text-left text-sm transition-colors outline-none focus-visible:ring-3"
            onClick={() => {
              trackSuggestionUsed(repoConnected)
              surface.setDraft(
                'new',
                ask.charAt(0).toUpperCase() + ask.slice(1),
              )
            }}
          >
            {ask.charAt(0).toUpperCase() + ask.slice(1)}
          </button>
        ))}
      </div>
    </div>
  )
}
