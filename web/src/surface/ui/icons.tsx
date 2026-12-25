import {
  ArrowLeft,
  ArrowUp,
  ArrowUpRight,
  ChevronRight,
  CornerDownRight,
  Check,
  ChevronDown,
  CircleHelp,
  Clock,
  Download,
  File,
  Ellipsis,
  FileDiff,
  FileText,
  GitPullRequest,
  Globe,
  House,
  Link,
  ListTree,
  LogOut,
  Maximize2,
  Paperclip,
  Pin,
  PanelLeft,
  PanelRight,
  Plus,
  Smartphone,
  Square,
  SquareTerminal,
  SunMoon,
  Undo2,
  X,
} from 'lucide-react'

// The surface's icons, at the sizes it shows them.

const ic = 'size-3.5'

// What is done with a passage, a message or a thread (work 194), drawn as one set: one light line.
const act = (d: string) => (
  <svg viewBox="0 0 16 16" className="size-4" fill="none" stroke="currentColor" strokeWidth={1.3} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d={d} />
  </svg>
)
export const I = {
  pr: <GitPullRequest className={ic} />,
  files: <FileDiff className={ic} />,
  globe: <Globe className={ic} />,
  device: <Smartphone className={ic} />,
  doc: <FileText className={ic} />,
  chev: <ChevronDown className="size-3" />,
  chevR: <ChevronRight className="size-3.5" />,
  home: <House className="size-4" />,
  move: <CornerDownRight className={ic} />,
  out: <ArrowUpRight className={ic} />,
  threads: <ListTree className={ic} />,
  dots: <Ellipsis className="size-4" />,
  stop: <Square className="size-2.5 fill-current" />,
  check: <Check className={ic} />,
  reopen: <Undo2 className={ic} />,
  keep: <Pin className={ic} />,
  link: <Link className={ic} />,
  clock: <Clock className={ic} />,
  up: <ArrowUp className={ic} />,
  back: <ArrowLeft className={ic} />,
  side: <PanelLeft className="size-4" />,
  pane: <PanelRight className="size-4" />,
  plus: <Plus className={ic} />,
  theme: <SunMoon className="size-4" />,
  inspect: <SquareTerminal className="size-4" />,
  help: <CircleHelp className="size-4" />,
  signOut: <LogOut className="size-4" />,
  attach: <Paperclip className="size-4" />,
  x: <X className="size-3" />,
  expand: <Maximize2 className={ic} />,
  file: <File className={ic} />,
  download: <Download className={ic} />,
  link: act('M6.7 9.3a2.6 2.6 0 0 0 3.7 0l2.3-2.3a2.6 2.6 0 0 0-3.7-3.7l-.9.9M9.3 6.7a2.6 2.6 0 0 0-3.7 0L3.3 9a2.6 2.6 0 0 0 3.7 3.7l.9-.9'),
  look: act('M13.5 2.5 7.25 8.75M13.5 2.5 9.6 13.4 7.25 8.75 2.6 6.4z'),
  // A highlight is its colour.
  swatch: <span className="bg-mark ring-mark-edge block size-3 rounded-full ring-1 ring-inset" />,
}
