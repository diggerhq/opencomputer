// What a click on something inside a row (Row.tsx) does instead of opening
// the row: spread on a chip or a button there.
export const own = (f: () => void) => ({
  onClick: (e: React.MouseEvent) => {
    e.stopPropagation()
    f()
  },
  onKeyDown: (e: React.KeyboardEvent) => {
    e.stopPropagation()
    if (e.key === 'Enter') f()
  },
})
