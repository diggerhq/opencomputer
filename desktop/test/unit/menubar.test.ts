import { describe, expect, test, vi } from 'vitest'
import { iconFace, iconMenu, LISTED, parseWaiting, settingsMenu } from '../../src/main/menubar'
import { defaults, hotkeyLabel, parseSettings, type Settings } from '../../src/main/settings'

describe('settings: anything unknown is the default', () => {
  test('a missing or damaged file', () => {
    expect(parseSettings(null, 'darwin')).toEqual({ menuBar: 'count', dockBadge: true, hotkey: 'Alt+Space' })
    expect(parseSettings('{not json', 'linux')).toEqual({ menuBar: 'count', dockBadge: true, hotkey: 'Control+Alt+Space' })
  })
  test('kept choices, refused values', () => {
    expect(parseSettings('{"menuBar":"off","dockBadge":false,"hotkey":null}', 'darwin')).toEqual({ menuBar: 'off', dockBadge: false, hotkey: null })
    // Alt+Space is the window menu on Windows: not a choice there.
    expect(parseSettings('{"menuBar":"loud","dockBadge":"yes","hotkey":"Alt+Space"}', 'win32')).toEqual(defaults('win32'))
  })
  test('shortcuts as the platform writes them', () => {
    expect(hotkeyLabel('Command+Shift+Space', 'darwin')).toBe('⇧⌘Space')
    expect(hotkeyLabel('Control+Alt+Space', 'darwin')).toBe('⌃⌥Space')
    expect(hotkeyLabel('Control+Alt+Space', 'win32')).toBe('Ctrl+Alt+Space')
  })
})

describe('the menu bar icon', () => {
  const s: Settings = defaults('darwin')
  const actions = () => ({ open: vi.fn(), showMain: vi.fn(), set: vi.fn(), quit: vi.fn() })

  test('its face: a dot and the count, the dot alone, or nothing waiting', () => {
    expect(iconFace(3, 'count')).toMatchObject({ dot: true, title: '3' })
    expect(iconFace(3, 'dot')).toMatchObject({ dot: true, title: '' })
    expect(iconFace(0, 'count')).toEqual({ dot: false, title: '', tooltip: 'OpenComputer' })
  })

  test('lists what waits, opens it at its ask, and offers the rest', () => {
    const items = Array.from({ length: LISTED + 2 }, (_, i) => ({ threadId: `cs_${i}`, title: `Thread ${i}`, body: 'Needs you', ...(i === 0 ? { askId: 'ak_0' } : {}) }))
    const a = actions()
    const menu = iconMenu(items, items.length, s, a, 'darwin')
    expect(menu[0]).toMatchObject({ label: 'Waiting on you', enabled: false })
    menu[1].click!(undefined as never, undefined, undefined as never)
    expect(a.open).toHaveBeenCalledWith({ threadId: 'cs_0', askId: 'ak_0' })
    expect(menu.filter((m) => m.label?.startsWith('Thread '))).toHaveLength(LISTED)
    expect(menu.find((m) => m.label === 'Show All (2 more)')).toBeTruthy()
    expect(menu.find((m) => m.label === 'New Thread')).toMatchObject({ accelerator: 'Alt+Space', registerAccelerator: false })
    menu.find((m) => m.label === 'Hide Menu Bar Icon')!.click!(undefined as never, undefined, undefined as never)
    expect(a.set).toHaveBeenCalledWith({ menuBar: 'off' })
  })

  test('an older UI bundle sends only the count', () => {
    const menu = iconMenu([], 2, s, actions(), 'darwin')
    expect(menu.map((m) => m.label)).toContain('Show 2 in OpenComputer')
  })

  test('settings: the shortcut can be turned off', () => {
    const a = actions()
    const shortcut = settingsMenu(s, a, 'darwin').find((m) => m.label === 'New Thread Shortcut')!
    const items = shortcut.submenu as { label: string; checked: boolean; click(): void }[]
    expect(items.map((i) => i.label)).toEqual(['⌥Space', '⌃⌥Space', '⇧⌘Space', 'None'])
    items.at(-1)!.click()
    expect(a.set).toHaveBeenCalledWith({ hotkey: null })
  })

  test('what the page sends is checked whole', () => {
    expect(parseWaiting([{ threadId: 'cs_1', title: 'A', body: 'B' }])).toEqual([{ threadId: 'cs_1', title: 'A', body: 'B' }])
    expect(parseWaiting([{ threadId: 'cs_1', title: 'A' }])).toBeNull()
    expect(parseWaiting([{ threadId: 'cs_1', title: 'x'.repeat(300), body: 'B' }])).toBeNull()
    expect(parseWaiting('cs_1')).toBeNull()
  })
})
