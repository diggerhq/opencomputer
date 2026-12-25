// Draw a state without the pointer: copy every `:hover` / `:focus-visible` rule the page has to a
// `[data-force=…]` twin, so a sample can be held in that state. Runs once, in the gallery only.
export function twinStates() {
  const walk = (
    list: CSSRuleList,
    into: CSSStyleSheet | CSSGroupingRule | CSSStyleRule,
  ) => {
    for (const rule of Array.from(list)) {
      if (rule instanceof CSSStyleRule) {
        const sel = rule.selectorText
        if (/:hover|:focus-visible/.test(sel)) {
          const twin = sel
            .replace(/:hover/g, '[data-force=hover]')
            .replace(/:focus-visible/g, '[data-force=focus]')
          try {
            into.insertRule(
              rule.cssText.replace(sel, twin),
              into.cssRules.length,
            )
          } catch {
            /* a selector the browser will not take as a twin */
          }
        }
        if (rule.cssRules?.length) walk(rule.cssRules, rule)
      } else if ('cssRules' in rule && (rule as CSSGroupingRule).cssRules) {
        walk((rule as CSSGroupingRule).cssRules, rule as CSSGroupingRule)
      }
    }
  }
  for (const sheet of Array.from(document.styleSheets)) {
    try {
      walk(sheet.cssRules, sheet)
    } catch {
      /* cross-origin */
    }
  }
}
