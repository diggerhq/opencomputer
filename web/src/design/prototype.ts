// PROTOTYPE. Loaded only when VITE_PREVIEW=1. Query flags:
//   ?direction=a|b|c   token world (directions.css)
//   ?layout=column|doc|activity   decluttered track
//   ?ia=1              quiet sidebar footer (account menu only)
//   ?gate=loading|error
//   ?prompt=connection inline GitHub prompt
//   ?live=reading|tests|thinking|1   persistent status line (1 cycles)
// Direction C is dark-first unless ?light=1. A and B are light unless ?dark=1.

import './directions.css'

const q = new URLSearchParams(location.search)
const direction = q.get('direction')
if (direction === 'a' || direction === 'b' || direction === 'c') {
  document.documentElement.dataset.ocDirection = direction
  const dark =
    direction === 'c' ? q.get('light') !== '1' : q.get('dark') === '1'
  document.documentElement.classList.toggle('dark', dark)
}
const layout = q.get('layout')
if (layout === 'column' || layout === 'doc' || layout === 'activity') {
  document.documentElement.dataset.ocLayout = layout
}
if (q.get('ia') === '1' || layout) {
  document.documentElement.dataset.ocIa = '1'
}
const live = q.get('live')
if (live) document.documentElement.dataset.ocLive = live
