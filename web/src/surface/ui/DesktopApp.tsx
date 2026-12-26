import { useState, type ReactNode } from 'react'
import { Monitor } from 'lucide-react'
import { Button } from '@/components/ui/button'
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from '@/components/ui/popover'
import { I } from './icons'
import { Tip } from './Tip'

// The web tab's way to the desktop app: a mark for the browser's OS in the
// list's footer that opens a card with its download (the edge's
// /desktop/download/<target>, a 302 to the latest stable installer), until
// the person says not to show it again.

const KEY = 'oc.desktop-app'

// Apple's and Microsoft's marks, which lucide does not draw (it carries no
// brand logos).
const apple = (
  <svg viewBox="0 0 24 24" fill="currentColor" className="size-4" aria-hidden>
    <path d="M16.37 12.79c-.02-2.3 1.88-3.4 1.96-3.46-1.07-1.56-2.73-1.78-3.32-1.8-1.41-.14-2.76.83-3.47.83-.72 0-1.82-.81-2.99-.79-1.54.02-2.96.9-3.75 2.27-1.6 2.78-.41 6.89 1.15 9.14.76 1.1 1.67 2.34 2.86 2.29 1.15-.05 1.58-.74 2.97-.74 1.38 0 1.77.74 2.98.72 1.23-.02 2.01-1.12 2.76-2.23.87-1.28 1.23-2.52 1.25-2.58-.03-.01-2.39-.92-2.4-3.65ZM14.1 6.04c.63-.77 1.06-1.83.94-2.89-.91.04-2.01.61-2.66 1.37-.58.67-1.09 1.76-.96 2.8 1.02.08 2.05-.52 2.68-1.28Z" />
  </svg>
)
const windows = (
  <svg viewBox="0 0 24 24" fill="currentColor" className="size-3.5" aria-hidden>
    <path d="M3 3h8.5v8.5H3zM12.5 3H21v8.5h-8.5zM3 12.5h8.5V21H3zM12.5 12.5H21V21h-8.5z" />
  </svg>
)

type Os = {
  name: string
  mark: ReactNode
  hotkey: string
  download: { label: string; target: string }
  // A second installer, for systems the first doesn't suit.
  other?: { label: string; target: string }
}

const OS: Record<'mac' | 'windows' | 'linux', Os> = {
  mac: {
    name: 'macOS',
    mark: apple,
    hotkey: '⌥Space',
    download: { label: 'Download for macOS', target: 'mac' },
  },
  windows: {
    name: 'Windows',
    mark: windows,
    hotkey: 'Ctrl+Alt+Space',
    download: { label: 'Download for Windows', target: 'windows' },
  },
  linux: {
    name: 'Linux',
    mark: <Monitor className="size-4" />,
    hotkey: 'Ctrl+Alt+Space',
    download: { label: 'Download AppImage', target: 'linux-appimage' },
    other: { label: '.deb', target: 'linux-deb' },
  },
}

// An iPad's Safari says Macintosh too; it alone has a touch screen. Android
// and ChromeOS say Linux, and run none of these.
function detect(): Os | null {
  const ua = navigator.userAgent
  if (/Macintosh/.test(ua)) return navigator.maxTouchPoints < 2 ? OS.mac : null
  if (/Windows/.test(ua)) return OS.windows
  if (/Linux/.test(ua) && !/Android|CrOS/.test(ua)) return OS.linux
  return null
}

export function DesktopApp() {
  const [os] = useState(detect)
  const [hidden, setHidden] = useState(
    () => localStorage.getItem(KEY) === 'hidden',
  )
  const [open, setOpen] = useState(false)
  if (!os || hidden) return null
  const href = (target: string) => `/desktop/download/${target}`
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tip label={os.name}>
        <PopoverTrigger asChild>
          <Button
            variant="ghost"
            size="icon-sm"
            className="text-muted-foreground"
            aria-label={`OpenComputer for ${os.name}`}
          >
            {os.mark}
          </Button>
        </PopoverTrigger>
      </Tip>
      <PopoverContent side="top" align="end" className="w-80 p-4">
        <div className="text-strong flex items-center gap-2 font-medium">
          {os.mark}OpenComputer for {os.name}
        </div>
        <p className="text-muted-foreground mt-1.5">
          Your threads in their own window, with notifications and a hotkey (
          {os.hotkey}) to start one from anywhere.
        </p>
        <div className="mt-3 flex items-center gap-2">
          <Button asChild variant="secondary" size="sm">
            <a href={href(os.download.target)} onClick={() => setOpen(false)}>
              {I.download}
              {os.download.label}
            </a>
          </Button>
          {os.other && (
            <Button asChild variant="ghost" size="sm">
              <a href={href(os.other.target)} onClick={() => setOpen(false)}>
                {os.other.label}
              </a>
            </Button>
          )}
        </div>
        <Button
          variant="link"
          size="sm"
          className="text-muted-foreground mt-1 h-auto px-0"
          onClick={() => {
            localStorage.setItem(KEY, 'hidden')
            setHidden(true)
          }}
        >
          Don't show again
        </Button>
      </PopoverContent>
    </Popover>
  )
}
