import { Pressable } from '@/components/ui/pressable'
import { useQuery } from '@tanstack/react-query'
import type { ResultRow } from '@opencomputer/sdk/computer'
import { cn } from '@/lib/utils'
import { useS, useSurface } from '../hooks'
import { I } from './icons'
import { MEASURE } from './pane-classes'
import { resultTitle } from './result-text'
import { isHtmlFile, isImageRef, loadSentFile, showInThread } from './sent-file'

// Images and HTML pages the agent saved, shown on the thread itself. A
// screenshot otherwise exists only as a chip, which is why a session can say
// it posted one and the page shows nothing. Small thumbnails in one row, so
// however many there are they do not crowd out the conversation, and the row
// folds away (remembered) once they are no longer of interest.

function One({ result }: { result: ResultRow }) {
  const surface = useSurface()
  const name = resultTitle(result)
  const file = useQuery({
    queryKey: ['surface', 'file', result.id],
    queryFn: () => loadSentFile((id) => surface.file(id), result.id),
    retry: false,
    refetchOnWindowFocus: false,
    staleTime: Infinity,
  })
  const html = file.data ? isHtmlFile(result.ref, file.data.text) : false
  const text = html ? (file.data?.text ?? null) : null
  const image =
    file.data?.blob.type.startsWith('image/') && isImageRef(result.ref)
      ? file.data.url
      : null
  if (!text && !image) return null
  return (
    <div
      role="button"
      tabIndex={0}
      title={name}
      className="ring-border block h-20 w-32 flex-none cursor-pointer overflow-hidden rounded-md text-left ring-1"
      onClick={() => surface.openResult(result)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') surface.openResult(result)
      }}
    >
      {text ? (
        <iframe
          sandbox=""
          srcDoc={text}
          title={name}
          className="pointer-events-none h-[400%] w-[400%] origin-top-left scale-25 border-0 bg-white"
        />
      ) : (
        <img
          src={image ?? undefined}
          alt={name}
          className="size-full bg-white object-cover object-top"
        />
      )}
    </div>
  )
}

export function Delivered({ results }: { results: ResultRow[] }) {
  const surface = useSurface()
  const hidden = useS((s) => s.previewsHidden)
  const shown = results.filter(showInThread)
  if (!shown.length) return null
  return (
    <div className={`${MEASURE} flex flex-none flex-col gap-2 border-b py-2`}>
      <Pressable
        type="button"
        className="text-muted-foreground hover:text-foreground flex items-center gap-1 self-start text-xs"
        aria-expanded={!hidden}
        onClick={() => surface.setPreviewsHidden(!hidden)}
      >
        {hidden ? 'Show' : 'Hide'} previews ({shown.length})
        <span className={cn('transition-transform', hidden && '-rotate-90')}>{I.chev}</span>
      </Pressable>
      {!hidden && (
        <div className="flex gap-2 overflow-x-auto pb-1">
          {shown.map((r) => (
            <One key={r.id} result={r} />
          ))}
        </div>
      )}
    </div>
  )
}
