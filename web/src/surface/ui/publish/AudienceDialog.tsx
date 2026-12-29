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
import { whyNot } from '../../store/bot-calls'
import { AudienceChoice } from './AudienceChoice'
import type { People } from './people'
import { audienceOf, sentence, type Who } from './publish-form'

/** Changes who can talk to a published bot. */
export function AudienceDialog({
  bot,
  name,
  people,
  onClose,
}: {
  bot: Bot
  name: string
  people: People | null
  onClose: (changed: boolean) => void
}) {
  const surface = useSurface()
  const [who, setWho] = useState<Who>(() =>
    bot.audience === 'org' || !bot.audience
      ? { everyone: true, named: new Set() }
      : { everyone: false, named: new Set(bot.audience.people) },
  )
  const [saving, setSaving] = useState(false)
  const [failed, setFailed] = useState<string>()
  const nobody = !who.everyone && !who.named.size
  const save = async () => {
    setSaving(true)
    setFailed(undefined)
    try {
      await surface.setAudience(bot.id, audienceOf(who))
      onClose(true)
    } catch (e) {
      setFailed(`Not changed. ${sentence(whyNot(e))}`)
      setSaving(false)
    }
  }
  return (
    <TaskDialog
      narrow
      open
      onOpenChange={(open) => !open && !saving && onClose(false)}
    >
      <TaskHead title={`Who can talk to ${name}`}>
        Someone you take out keeps their chat to read, and can’t write in it.
      </TaskHead>
      <TaskBody>
        <AudienceChoice who={who} onChange={setWho} people={people} />
      </TaskBody>
      <TaskFoot
        error={failed}
        note={
          nobody
            ? 'Name at least one person who can talk to it.'
            : 'You can read every chat.'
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
