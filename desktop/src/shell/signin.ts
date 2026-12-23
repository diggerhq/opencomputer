// The shell's own sign-in page, shown while there is no principal.
import type { OcBridge } from '../shared/bridge'

const oc = (window as unknown as { oc: OcBridge }).oc
const go = document.getElementById('go') as HTMLButtonElement
const line = document.getElementById('line')!
const error = document.getElementById('error')!

go.addEventListener('click', () => {
  go.disabled = true
  error.textContent = ''
  line.textContent = 'Finish in your browser, then come back here.'
  oc.send({ t: 'signin' })
  // The browser tab may be closed without an answer: let the person start again.
  setTimeout(() => (go.disabled = false), 5000)
})

// Return signs in from anywhere on the page, without a focus ring on first paint.
document.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && document.activeElement !== go && !go.disabled) go.click()
})

oc.on((msg) => {
  if (msg.t !== 'signin.error') return
  go.disabled = false
  line.textContent = 'Opens your browser.'
  error.textContent = msg.message
})
