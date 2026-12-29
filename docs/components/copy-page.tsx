'use client';
// Mintlify's contextual menu: "Copy page" split button with view/open-in options (docs.json `contextual`).
import { useEffect, useRef, useState } from 'react';

export function CopyPage({ markdownUrl, githubUrl }: { markdownUrl: string; githubUrl: string }) {
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const close = (e: MouseEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, []);

  async function copy() {
    const text = await fetch(markdownUrl).then((r) => r.text());
    await navigator.clipboard.writeText(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  }
  const abs = () => (typeof window === 'undefined' ? markdownUrl : new URL(markdownUrl, window.location.href).href);
  const prompt = () => encodeURIComponent(`Read from ${abs()} so I can ask questions about it.`);
  const items: { title: string; desc: string; href?: () => string; onClick?: () => void; icon: React.ReactNode }[] = [
    { title: 'Copy page', desc: 'Copy page as Markdown for LLMs', onClick: copy, icon: I.copy },
    { title: 'View as Markdown', desc: 'View this page as plain text', href: () => markdownUrl, icon: I.md },
    { title: 'Open in ChatGPT', desc: 'Ask questions about this page', href: () => `https://chatgpt.com/?hints=search&q=${prompt()}`, icon: I.ext },
    { title: 'Open in Claude', desc: 'Ask questions about this page', href: () => `https://claude.ai/new?q=${prompt()}`, icon: I.ext },
    { title: 'Open in Perplexity', desc: 'Ask questions about this page', href: () => `https://www.perplexity.ai/search/new?q=${prompt()}`, icon: I.ext },
    { title: 'Open in Cursor', desc: 'Open this page in Cursor', href: () => `cursor://anysphere.cursor-deeplink/prompt?text=${prompt()}`, icon: I.ext },
    { title: 'View on GitHub', desc: 'See the source of this page', href: () => githubUrl, icon: I.ext },
  ];
  return (
    <div className="oc-copy" ref={ref}>
      <button type="button" className="oc-copy-main" onClick={copy}>
        {copied ? I.check : I.copy}
        <span>{copied ? 'Copied' : 'Copy page'}</span>
      </button>
      <button type="button" className="oc-copy-more" aria-label="More actions" onClick={() => setOpen(!open)}>
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="m6 9 6 6 6-6" /></svg>
      </button>
      {open ? (
        <div className="oc-copy-menu" role="menu">
          {items.map((it) => {
            const inner = (<><span className="oc-copy-icon">{it.icon}</span><span><span className="oc-copy-title">{it.title}</span><span className="oc-copy-desc">{it.desc}</span></span></>);
            return it.href ? (
              <a key={it.title} role="menuitem" className="oc-copy-item" href={it.href()} target="_blank" rel="noreferrer" onClick={() => setOpen(false)}>{inner}</a>
            ) : (
              <button key={it.title} role="menuitem" type="button" className="oc-copy-item" onClick={() => { it.onClick?.(); setOpen(false); }}>{inner}</button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

const s = (d: React.ReactNode) => <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>{d}</svg>;
const I = {
  copy: s(<><rect x="8" y="4" width="12" height="16" rx="2" /><path d="M16 4V3a1 1 0 0 0-1-1H6a2 2 0 0 0-2 2v12a1 1 0 0 0 1 1h1" /></>),
  check: s(<path d="M20 6 9 17l-5-5" />),
  md: s(<><rect x="2" y="5" width="20" height="14" rx="2" /><path d="M6 15V9l3 3 3-3v6M17 9v6M15 13l2 2 2-2" /></>),
  ext: s(<><path d="M15 3h6v6M10 14 21 3M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" /></>),
};
