import type { ReactNode } from 'react'
import {
  Building2,
  Ellipsis,
  MessageSquare,
  TriangleAlert,
  User,
  Users,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { cn } from '@/lib/utils'
import { count, has, plural } from './accounts'
import type { Grant } from './api'

/** An account or a service on the list: what it is, where it works, and what waits on the person. */
export function AccountRow({
  icon,
  title,
  detail,
  grants,
  nowhere = 'Works nowhere yet.',
  onReread,
  org,
  flag,
  action,
  menu,
}: {
  icon: ReactNode
  title: string
  detail?: ReactNode
  /** Where it works; null when that could not be read. Left out when there is nothing to say yet. */
  grants?: Grant[] | null
  /** What an account that works nowhere says. */
  nowhere?: string
  /** Reads where it works again, after that failed. */
  onReread?: () => void
  org: string
  /** Something to look at. */
  flag?: string
  action?: ReactNode
  menu?: ReactNode
}) {
  return (
    <li className="phone:gap-3 phone:pl-4 flex items-start gap-4 py-3 pr-3 pl-5">
      <div className="flex size-9 shrink-0 items-center justify-center">
        {icon}
      </div>
      <div className="min-w-0 flex-1">
        {/* Narrow, the detail has the row's whole width, under the buttons. */}
        <div className="phone:gap-x-2 grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3">
          <h3
            className={cn(
              'phone:min-h-9 phone:content-center text-sm font-medium [overflow-wrap:anywhere]',
              !detail && 'min-h-9 content-center',
            )}
          >
            {title}
          </h3>
          {action || menu ? (
            <div className="wide:row-span-2 flex items-center gap-1">
              {action}
              {menu ? (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label={`More for ${title}`}
                    >
                      <Ellipsis />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end" className="w-auto min-w-52">
                    {menu}
                  </DropdownMenuContent>
                </DropdownMenu>
              ) : null}
            </div>
          ) : null}
          {detail ? (
            <p className="text-muted-foreground phone:col-span-2 wide:col-start-1 text-xs [overflow-wrap:anywhere]">
              {detail}
            </p>
          ) : null}
        </div>
        {flag ? (
          <p className="text-status-pending mt-1 flex items-start gap-1.5 text-xs text-pretty">
            <TriangleAlert aria-hidden className="mt-px size-3.5 shrink-0" />
            {flag}
          </p>
        ) : null}
        {grants?.length ? (
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
            <span className="text-muted-foreground mr-0.5 text-xs">
              Works in
            </span>
            {has(grants, 'user') ? (
              <Place icon={<User />}>Your threads</Place>
            ) : null}
            {has(grants, 'everyone') ? (
              <Place icon={<Building2 />}>Everyone at {org}</Place>
            ) : null}
            {has(grants, 'session') ? (
              <Place icon={<MessageSquare />}>
                {plural(count(grants, 'session'), 'thread')}
              </Place>
            ) : null}
            {has(grants, 'bot') ? (
              <Place icon={<Users />}>
                {plural(count(grants, 'bot'), 'published bot')}
              </Place>
            ) : null}
          </div>
        ) : grants ? (
          <p className="text-muted-foreground mt-1 text-xs text-pretty">
            {nowhere}
          </p>
        ) : grants === null ? (
          <p className="text-destructive mt-1 flex flex-wrap items-center gap-x-1 text-xs">
            Where it works can’t be read right now.
            <Button variant="link" size="meta" onClick={onReread}>
              Try again
            </Button>
          </p>
        ) : null}
      </div>
    </li>
  )
}

function Place({ icon, children }: { icon: ReactNode; children: ReactNode }) {
  return (
    <span className="inline-flex min-h-6 max-w-full items-center gap-1.5 rounded-full border px-2 text-xs [&_svg]:size-3 [&_svg]:shrink-0">
      {icon}
      <span className="min-w-0 truncate">{children}</span>
    </span>
  )
}
