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
  ListTree,
  LogOut,
  Maximize2,
  Paperclip,
  Plus,
  PanelLeft,
  PanelRight,
  Smartphone,
  SquarePen,
  Square,
  SquareTerminal,
  SunMoon,
  X,
} from 'lucide-react'

// The surface's icons, at the sizes it shows them.

// PROTOTYPE (work 194): the marks for acting on a place, drawn as one set: a 16 grid, one light
// line, the same optical size. Quote is what a quote looks like in the box: a bar and its lines.
const mark = (d: string) => (
  <svg viewBox="0 0 16 16" className="size-4" fill="none" stroke="currentColor" strokeWidth={1.3} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <path d={d} />
  </svg>
)

const ic = 'size-3.5'
export const I = {
  plus: <Plus className={ic} />,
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
  clock: <Clock className={ic} />,
  up: <ArrowUp className={ic} />,
  back: <ArrowLeft className={ic} />,
  side: <PanelLeft className="size-4" />,
  pane: <PanelRight className="size-4" />,
  compose: <SquarePen className="size-4" />,
  theme: <SunMoon className="size-4" />,
  inspect: <SquareTerminal className="size-4" />,
  help: <CircleHelp className="size-4" />,
  signOut: <LogOut className="size-4" />,
  attach: <Paperclip className="size-4" />,
  x: <X className="size-3" />,
  expand: <Maximize2 className={ic} />,
  file: <File className={ic} />,
  download: <Download className={ic} />,
  // PROTOTYPE (work 194): the three things done with what is pointed at, the same wherever they show.
  link: mark('M6.7 9.3a2.6 2.6 0 0 0 3.7 0l2.3-2.3a2.6 2.6 0 0 0-3.7-3.7l-.9.9M9.3 6.7a2.6 2.6 0 0 0-3.7 0L3.3 9a2.6 2.6 0 0 0 3.7 3.7l.9-.9'),
  quote: mark('M3 3.5v9M6.5 4.75H13M6.5 8H13M6.5 11.25h3.75'),
  // A highlight is its colour.
  swatch: <span className="bg-mark ring-mark-edge block size-3 rounded-full ring-1 ring-inset" />,
  look: mark('M13.5 2.5 7.25 8.75M13.5 2.5 9.6 13.4 7.25 8.75 2.6 6.4z'),
}
