import { notifyError } from '@/lib/errors'
import { useTransientFlag } from '@/lib/use-transient-flag'

/** Copy to the clipboard; "Copied" only once the write succeeds (the
 * clipboard can be blocked by permissions, and is missing outside a secure
 * context), and a notice when it fails. `text` may be read at the click. */
export function useCopy(
  text: string | (() => string),
  onCopy?: () => void,
  failure = "Couldn't copy to clipboard.",
) {
  const [copied, markCopied] = useTransientFlag(1500)
  const copy = () => {
    void Promise.resolve()
      .then(() =>
        navigator.clipboard.writeText(typeof text === 'string' ? text : text()),
      )
      .then(
        () => {
          markCopied()
          onCopy?.()
        },
        (e: unknown) => notifyError(failure, e),
      )
  }
  return [copied, copy] as const
}
