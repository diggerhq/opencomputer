import { createContext } from 'react'

// What the attachment chips (Attachments.tsx) share with the rest of the surface.

// An image this big or smaller is drawn as a thumbnail; a larger one, or one
// whose size is not known (a Slack file, design 022 7.1), is a chip to download.
export const THUMBNAIL_MAX_BYTES = 5 * 1024 * 1024

export const isImage = (a: { mimetype: string; bytes: number | null }) =>
  a.mimetype.startsWith('image/') && a.bytes !== null && a.bytes <= THUMBNAIL_MAX_BYTES

export function formatBytes(n: number | null): string {
  if (n === null) return ''
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`
  const mb = n / 1024 / 1024
  return `${mb < 10 ? Math.round(mb * 10) / 10 : Math.round(mb)} MB`
}

// The session the conversation on screen belongs to: where a chip reads its bytes from.
export const SessionContext = createContext<string>('')

// What this page has learned of the images it has drawn, by attachment id. A
// message off screen is taken out of the page and drawn again when it is
// scrolled back to: it then has its shape at once, and nothing around it moves.
export const seenImages = new Map<string, { w: number; h: number; url: string | null }>()

// `thumb`: one of several on a person's message, all at one height. `lone`: the
// only one. `large`: one the agent sent, a chart or a screenshot meant to be read.
export type ImageSize = 'thumb' | 'lone' | 'large'
const SIZE = {
  thumb: { h: 160, min: 72, max: 320 },
  lone: { h: 240, min: 104, max: 420 },
  large: { h: 320, min: 140, max: 640 },
} as const
const MIN_HEIGHT = 56

export type ImageBox = { width: number; height: number; fit: 'cover' | 'top' | 'whole' }

/**
 * The box an image is drawn in, and how it sits there. It keeps the image's
 * proportions within the size's bounds and never enlarges it: a small one stands
 * at its own size on a tile (`whole`). Only one too tall for the narrowest box
 * is cropped, to its top, and in a row also one too wide for the row's height.
 * Before its size is known the box is 4:3.
 */
export function imageBox(size: ImageSize, natural: { w: number; h: number } | null): ImageBox {
  const { h, min, max } = SIZE[size]
  if (!natural) return { width: Math.round((h * 4) / 3), height: h, fit: 'cover' }
  const row = size === 'thumb'
  const scale = row ? h / natural.h : Math.min(1, h / natural.h, max / natural.w)
  const width = Math.round(Math.min(max, Math.max(min, natural.w * scale)))
  const height = row ? h : Math.round(Math.max(MIN_HEIGHT, natural.h * scale))
  const fills = natural.w >= width && natural.h >= height
  return { width, height, fit: !fills ? 'whole' : natural.w / natural.h < width / height - 0.01 ? 'top' : 'cover' }
}
