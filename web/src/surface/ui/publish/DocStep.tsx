import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { Textarea } from '@/components/ui/textarea'
import { TaskBody, TaskFoot, TaskHead } from '@/components/task-dialog'
import { Rich } from '../Rich'

const focus = (el: HTMLElement | null) => el?.focus()

/** The Doc the new bot starts from, read whole, and changed here for the new bot only. */
export function DocStep({
  text,
  onChange,
  onDone,
}: {
  text: string
  onChange: (text: string) => void
  onDone: () => void
}) {
  const [editing, setEditing] = useState(!text.trim())
  return (
    <>
      <TaskHead title="The Doc it starts from" />
      {/* One height, read or edited. */}
      {editing ? (
        <TaskBody className="wide:flex-[0_1_60vh] flex flex-col p-3">
          <Textarea
            ref={focus}
            aria-label="The Doc it starts from"
            placeholder="What it should do, and what it should know."
            className="text-meta field-sizing-fixed min-h-0 flex-1 resize-none font-mono"
            value={text}
            onChange={(e) => onChange(e.target.value)}
          />
        </TaskBody>
      ) : (
        <TaskBody
          ref={focus}
          tabIndex={0}
          aria-label="The Doc it starts from"
          role="region"
          className="focus-visible:focus-ring wide:flex-[0_1_60vh] px-5 py-4 text-sm outline-none focus-visible:ring-inset"
        >
          <Rich text={text} />
        </TaskBody>
      )}
      <TaskFoot note={editing ? 'Only the new bot gets your changes.' : null}>
        {editing ? null : (
          <Button
            size="choice"
            variant="ghost"
            onClick={() => setEditing(true)}
          >
            Edit
          </Button>
        )}
        <Button size="choice" onClick={onDone}>
          Done
        </Button>
      </TaskFoot>
    </>
  )
}
