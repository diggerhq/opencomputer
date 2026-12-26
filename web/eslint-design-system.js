// The lint that keeps looks in one place (work 200): the parts in src/components/ui and the
// scales in src/index.css. What was there before each rule is counted in
// eslint-suppressions.json, which only shrinks.

// Classes that set how a Button looks, as against where it sits.
const LOOK =
  /(^|\s)([a-z-]+:)*(bg-|text-(?!left|center|right|start|end)|rounded|h-|min-h-|px-|py-|font-|shadow|border|size-)/

// A size, a corner or a colour written out where it is used, in place of a step of the scale.
const ONE_OFF =
  /(^|\s)(\S+:)*(text-\[[\d.]+(px|rem)\]|rounded(-[a-z]+)?-\[[\d.]+(px|rem|em)\]|(bg|text|border|fill|stroke|ring|outline|decoration)-\[#[0-9a-fA-F]{3,8}\])/

/** Every string written in an expression, and in what a name used in it was set to in this file. */
function strings(node, scope, seen = new Set()) {
  const out = []
  const walk = (n) => {
    if (!n || typeof n.type !== 'string') return
    if (n.type === 'Literal' && typeof n.value === 'string') out.push(n.value)
    else if (n.type === 'TemplateElement') out.push(n.value.cooked ?? '')
    else if (n.type === 'Identifier') {
      let s = scope
      let def
      while (s && !def) {
        def = s.set.get(n.name)
        s = s.upper
      }
      const init = def?.defs[0]?.node?.init
      if (init && def.defs[0].parent?.kind === 'const' && !seen.has(def)) {
        seen.add(def)
        walk(init)
      }
      return
    }
    for (const key of Object.keys(n)) {
      if (key === 'parent' || key === 'loc' || key === 'range') continue
      const v = n[key]
      if (Array.isArray(v)) v.forEach(walk)
      else if (v && typeof v === 'object') walk(v)
    }
  }
  walk(node)
  return out
}

export default {
  rules: {
    'button-look': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          look: 'A Button gets its look from variant, size, tone and shape, not from classes where it is used ("{{cls}}"): pick one, or add what is missing to src/components/ui/button.tsx. Classes here are for where it sits (margin, width, position, hidden).',
        },
      },
      create(context) {
        return {
          JSXOpeningElement(node) {
            if (
              node.name.type !== 'JSXIdentifier' ||
              node.name.name !== 'Button'
            )
              return
            const attr = node.attributes.find(
              (a) => a.type === 'JSXAttribute' && a.name.name === 'className',
            )
            if (!attr?.value) return
            const scope = context.sourceCode.getScope(node)
            for (const s of strings(attr.value, scope)) {
              const m = LOOK.exec(s)
              if (m) {
                const cls = s.slice(m.index).trim().split(/\s+/)[0]
                context.report({ node: attr, messageId: 'look', data: { cls } })
                return
              }
            }
          },
        }
      },
    },
    'scale-values': {
      meta: {
        type: 'problem',
        schema: [],
        messages: {
          oneOff:
            '"{{cls}}" is a one-off: use a step of the scale (text-3xs, text-2xs, text-xs, text-meta, text-sm; rounded-sm, rounded-md; a colour from src/index.css), or add the step there if one is missing.',
        },
      },
      create(context) {
        const check = (node, s) => {
          const m = ONE_OFF.exec(s)
          if (m)
            context.report({
              node,
              messageId: 'oneOff',
              data: { cls: s.slice(m.index).trim().split(/\s+/)[0] },
            })
        }
        return {
          Literal(node) {
            if (typeof node.value === 'string') check(node, node.value)
          },
          TemplateElement(node) {
            check(node, node.value.cooked ?? '')
          },
        }
      },
    },
  },
}
