import { describe, expect, it } from 'vitest'
import { commentMessage, frameMessage, pickLabel, type Pick } from './preview-comment'

const viewport = { width: 640, height: 900, scrollX: 0, scrollY: 120 }
const button: Pick = {
  kind: 'element',
  url: 'https://amber-owl-k3x9.opencomputer.app/pricing',
  viewport,
  selector: 'main > button.cta',
  tag: 'button',
  text: 'Sign up',
  html: '<button class="cta">Sign up</button>',
  rect: { x: 20, y: 300, width: 200, height: 44 },
}

describe('a comment on a preview', () => {
  it('tells the agent what was said, where, and on what element', () => {
    expect(commentMessage(button, ' make this green ')).toBe(
      [
        'make this green',
        '',
        'Comment on the preview, at https://amber-owl-k3x9.opencomputer.app/pricing (viewport 640×900, scrolled to 0,120):',
        '- Element `main > button.cta` "Sign up", at x 20, y 300, 200×44',
        '',
        '```html',
        '<button class="cta">Sign up</button>',
        '```',
      ].join('\n'),
    )
    expect(pickLabel(button)).toBe('button "Sign up"')
  })

  it('lists what an area holds', () => {
    const area: Pick = {
      kind: 'area',
      url: 'https://a.opencomputer.app/',
      viewport: { ...viewport, scrollY: 0 },
      rect: { x: 0, y: 0, width: 300, height: 100 },
      text: 'Logo | Menu',
      elements: [{ ...button, selector: 'header > img', text: '' }],
    }
    expect(commentMessage(area, 'too much space')).toContain('(viewport 640×900):\n- Area at x 0, y 0, 300×100, containing:\n  - `header > img`')
    expect(pickLabel(area)).toBe('Area 300×100 "Logo | Menu"')
  })

  it('reads only the script’s messages', () => {
    expect(frameMessage({ oc: 'ready', url: 'https://a.opencomputer.app/' })).toEqual({ oc: 'ready', url: 'https://a.opencomputer.app/' })
    expect(frameMessage({ oc: 'picked', pick: button })).toEqual({ oc: 'picked', pick: button })
    expect(frameMessage({ oc: 'picked', pick: { kind: 'x' } })).toBeNull()
    expect(frameMessage({ type: 'webpackHotUpdate' })).toBeNull()
    expect(frameMessage('hello')).toBeNull()
  })
})
