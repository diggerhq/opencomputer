import { useState, type DragEvent } from 'react'

// Files dragged onto a box (work 126): the Composer's and the start palette's.
// `over` is true while files are held over it. When files cannot be attached
// the drop is still taken, so the browser does not open the file instead.

const hasFiles = (e: DragEvent) => [...e.dataTransfer.types].includes('Files')

export function useFileDrop(canAttach: boolean, attach: (files: FileList) => void) {
  // A drag over the box, counted in and out through its children.
  const [count, setCount] = useState(0)
  return {
    over: count > 0,
    handlers: {
      onDragEnter: (e: DragEvent) => {
        if (!hasFiles(e)) return
        e.preventDefault()
        if (canAttach) setCount((n) => n + 1)
      },
      onDragOver: (e: DragEvent) => {
        if (!hasFiles(e)) return
        e.preventDefault()
        e.dataTransfer.dropEffect = canAttach ? 'copy' : 'none'
      },
      onDragLeave: (e: DragEvent) => {
        if (hasFiles(e)) setCount((n) => Math.max(0, n - 1))
      },
      onDrop: (e: DragEvent) => {
        if (!hasFiles(e)) return
        e.preventDefault()
        setCount(0)
        attach(e.dataTransfer.files)
      },
    },
  }
}
