import { ArrowUpRight } from 'lucide-react'
import { TaskBody, TaskFoot, TaskHead } from '@/components/task-dialog'
import { Button } from '@/components/ui/button'
import { Spinner } from '@/components/ui/spinner'
import { isSecurePage } from './accounts'
import type { Connection, Connector } from './api'

/** While the person signs in, or enters a key, in the other window. */
export function SignIn({
  connector,
  connection,
  opened,
  onOpen,
  onClose,
}: {
  connector: Connector
  connection: Connection
  /** The browser let the window open by itself. */
  opened: boolean
  onOpen: (url: string) => void
  onClose: () => void
}) {
  const url = connection.next?.url
  const key = connection.next?.action === 'enter_header'
  const what = key
    ? `Enter your ${connector.name} key`
    : `Sign in to ${connector.name}`
  return (
    <>
      <TaskHead title={connector.name}>
        {key
          ? 'It takes a key, which you make in your account there.'
          : 'With your own account there.'}
      </TaskHead>
      <TaskBody className="px-5 py-6">
        <div className="flex items-start gap-3">
          {opened ? <Spinner className="mt-0.5" /> : null}
          <div>
            <p role="status" className="text-sm font-medium">
              {opened ? `${what} in the window that opened` : what}
            </p>
            {url && !isSecurePage(url) ? (
              <p role="alert" className="mt-0.5 text-xs text-pretty">
                {connector.name} gave a page whose address isn’t a secure one
                (https), so it can’t be opened from here. Whoever runs{' '}
                {connector.name} has to change that.
              </p>
            ) : (
              <>
                <p className="text-muted-foreground mt-0.5 text-xs text-pretty">
                  {key
                    ? 'It goes on a page of its own, where agents can’t see it.'
                    : 'You sign in on their site, not here.'}{' '}
                  This carries on by itself when you’re done.
                </p>
                {url ? (
                  <Button
                    variant={opened ? 'ghost' : 'default'}
                    size="sm"
                    phone="act"
                    className={opened ? 'mt-3 -ml-2' : 'mt-3'}
                    onClick={() => onOpen(url)}
                  >
                    {opened ? 'Open the window again' : 'Open the page'}
                    <ArrowUpRight aria-hidden />
                  </Button>
                ) : null}
              </>
            )}
          </div>
        </div>
      </TaskBody>
      <TaskFoot note="If you close this, you can go on from the list.">
        <Button size="choice" variant="ghost" onClick={onClose}>
          Close
        </Button>
      </TaskFoot>
    </>
  )
}
