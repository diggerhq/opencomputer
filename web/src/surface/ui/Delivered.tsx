import { useQuery } from '@tanstack/react-query'
import type { ResultRow } from '@opencomputer/sdk/computer'
import { useSurface } from '../hooks'
import { MEASURE } from './pane-classes'
import { resultTitle } from './result-text'
import { isHtmlFile, isImageRef, loadSentFile, showInThread } from './sent-file'

// Images and HTML pages the agent saved, shown on the thread itself. A
// screenshot otherwise exists only as a chip, which is why a session can say
// it posted one and the page shows nothing.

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
      className="ring-border block w-full overflow-hidden rounded-lg text-left ring-1"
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
          className="pointer-events-none h-64 w-full border-0 bg-white"
        />
      ) : (
        <img
          src={image ?? undefined}
          alt={name}
          className="max-h-64 w-full bg-white object-contain"
        />
      )}
    </div>
  )
}

export function Delivered({ results }: { results: ResultRow[] }) {
  const shown = results.filter(showInThread)
  if (!shown.length) return null
  return (
    <div className={`${MEASURE} flex flex-none flex-col gap-3 border-b py-3`}>
      {shown.map((r) => (
        <One key={r.id} result={r} />
      ))}
    </div>
  )
}
