'use client';
// Mintlify's mint navbar: wordmark left, search centered, links + primary button + theme toggle right.
import Link from 'next/link';
import { useSearchContext } from 'fumadocs-ui/contexts/search';
import { useSidebar } from 'fumadocs-ui/components/sidebar/base';
import { useTheme } from 'next-themes';
import { usePathname } from 'next/navigation';
import { useTreeContext } from 'fumadocs-ui/contexts/tree';
import type { ComponentProps } from 'react';
import config from '../docs.json';

export function Header(props: ComponentProps<'header'>) {
  const { setOpenSearch } = useSearchContext();
  const { setOpen, open } = useSidebar();
  const { resolvedTheme, setTheme } = useTheme();
  const crumb = useCrumb();
  return (
    <header id="navbar" {...props} className="oc-navbar">
      <div className="oc-navbar-inner">
        <div className="oc-navbar-left">
          <Link href={config.logo.href} className="oc-wordmark" aria-label="OpenComputer">opencomputer</Link>
        </div>
        <div className="oc-navbar-center">
          <button type="button" className="oc-search" onClick={() => setOpenSearch(true)}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></svg>
            <span className="oc-search-text">Search...</span>
            <kbd className="oc-search-kbd">Ctrl K</kbd>
          </button>
        </div>
        <div className="oc-navbar-right">
          {config.navbar.links.map((l) => (
            <a key={l.href} href={l.href} className="oc-navbar-link">{l.label}</a>
          ))}
          <a href={config.navbar.primary.href} className="oc-navbar-primary">
            {config.navbar.primary.label}
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="m9 18 6-6-6-6" /></svg>
          </a>
          <button type="button" className="oc-search-icon" aria-label="Search" onClick={() => setOpenSearch(true)}>
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></svg>
          </button>
          <button
            type="button"
            className="oc-theme-toggle"
            aria-label="Toggle dark mode"
            onClick={() => setTheme(resolvedTheme === 'dark' ? 'light' : 'dark')}
          >
            <svg className="oc-sun" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden><circle cx="12" cy="12" r="4" /><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41" /></svg>
            <svg className="oc-moon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z" /></svg>
          </button>
        </div>
      </div>
      <div className="oc-navbar-sub">
        <button type="button" className="oc-menu-toggle" aria-label="Open navigation" onClick={() => setOpen(!open)}>
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden><path d="M4 6h16M4 12h16M4 18h16" /></svg>
        </button>
        {crumb ? (
          <div className="oc-crumb">
            {crumb.group ? <><span>{crumb.group}</span><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><path d="m9 18 6-6-6-6" /></svg></> : null}
            <span className="oc-crumb-page">{crumb.page}</span>
          </div>
        ) : null}
      </div>
    </header>
  );
}

/** Group and page title of the current page, for the mobile breadcrumb row. */
function useCrumb() {
  const pathname = usePathname().replace(/\/$/, '');
  const { root } = useTreeContext();
  let group = '';
  for (const node of root.children) {
    if (node.type === 'separator') group = String(node.name ?? '');
    else if (node.type === 'page' && node.url === pathname) return { group, page: node.name };
  }
  return null;
}
