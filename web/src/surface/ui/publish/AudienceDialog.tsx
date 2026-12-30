import { useState } from 'react'
import type { Bot } from '@opencomputer/sdk/computer'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/ui/spinner'
import {
  TaskBody,
  TaskDialog,
  TaskFoot,
  TaskHead,
} from '@/components/task-dialog'
import { useSurface } from '../../hooks'
import { AudienceChoice } from './AudienceChoice'
import { usePeople } from './people'
import { audienceOf, stillHere, whyNotChanged, type Who } from './publish-form'

/** Changes who can talk to a published bot. */
export function AudienceDialog({
  bot,
  name,
  onClose,
}: {
  bot: Bot
  name: string
  onClose: (changed: boolean) => void
}) {
  const surface = useSurface()
  const people = usePeople()
  const [chosen, setWho] = useState<Who>(() =>
    bot.audience === 'org' || !bot.audience
      ? { everyone: true, named: new Set() }
      : { everyone: false, named: new Set(bot.audience.people) },
  )
  const who = stillHere(chosen, people?.members)
  const [saving, setSaving] = useState(false)
  const [failed, setFailed] = useState<string>()
  const nobody = !who.everyone && !who.named.size
  const had = bot.audience === 'org' ? null : bot.audience?.people
  const fewer =
    !who.everyone && (had ? had.some((id) => !who.named.has(id)) : true)
  const save = async () => {
    setSaving(true)
    setFailed(undefined)
    try {
      await surface.setAudience(bot.id, audienceOf(who))
      onClose(true)
    } catch (e) {
      setFailed(whyNotChanged(e))
      setSaving(false)
    }
  }
  return (
    <TaskDialog
      narrow
      open
      onOpenChange={(open) => !open && !saving && onClose(false)}
    >
      <TaskHead title={`Who can talk to ${name}`} />
      <TaskBody className="px-3 py-2">
        <AudienceChoice who={who} onChange={setWho} />
      </TaskBody>
      <TaskFoot
        error={failed}
        note={
          fewer ? 'Anyone you take out can still read their chat.' : undefined
        }
      >
        <Button
          size="choice"
          variant="ghost"
          disabled={saving}
          onClick={() => onClose(false)}
        >
          Cancel
        </Button>
        <Button
          size="choice"
          disabled={saving || nobody}
          onClick={() => void save()}
        >
          {saving ? <Spinner /> : null} Save
        </Button>
      </TaskFoot>
    </TaskDialog>
  )
}
