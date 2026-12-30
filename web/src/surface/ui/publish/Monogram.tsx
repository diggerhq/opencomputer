/** A bot's mark, wherever it is drawn as a thing of its own: its first letter on a rounded square. */
export function Monogram({ name }: { name: string }) {
  return (
    <span
      aria-hidden
      className="bg-muted grid size-10 flex-none place-items-center rounded-lg text-base font-semibold select-none"
    >
      {(Array.from(name.trim())[0] ?? '?').toUpperCase()}
    </span>
  )
}
