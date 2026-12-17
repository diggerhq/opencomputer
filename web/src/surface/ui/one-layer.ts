// Escape closes this layer only (R19): the surface's own Escape never sees it.
// For a menu or a picker, whose open state is its own.
export const oneLayer = (e: KeyboardEvent) => e.stopPropagation()

// Escape on a sheet the store opens (the palette, the keys): the dialog does
// not close itself; the key goes on to the surface's one chain (keys.ts),
// which closes the first layer that applies.
export const toChain = (e: KeyboardEvent) => e.preventDefault()
