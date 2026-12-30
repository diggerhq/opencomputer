import { source } from '@/lib/source';
import { DocsBody, DocsDescription, DocsPage, DocsTitle } from 'fumadocs-ui/layouts/notebook/page';
import { notFound } from 'next/navigation';
import { getMDXComponents } from '@/components/mdx';
import type { Metadata } from 'next';
import { createRelativeLink } from 'fumadocs-ui/mdx';
import { getNavTree } from '@/lib/source';
import { CopyPage } from '@/components/copy-page';
import { gitConfig } from '@/lib/shared';

function groupOf(url: string) {
  let group = '';
  for (const node of getNavTree().children) {
    if (node.type === 'separator') group = String(node.name);
    else if (node.type === 'page' && node.url === url) return group;
  }
  return '';
}

// Mintlify renders `code` spans and curly quotes in frontmatter descriptions.
function smart(text: string) {
  return text
    .replace(/(\w)'/g, '$1\u2019')
    .replace(/'/g, '\u2018')
    .replace(/"(?=\w)/g, '\u201c')
    .replace(/"/g, '\u201d');
}
function inlineCode(text: string) {
  return text.split(/`([^`]+)`/).map((part, i) => (i % 2 ? <code key={i}>{part}</code> : smart(part)));
}

export default async function Page(props: PageProps<'/[...slug]'>) {
  const params = await props.params;
  const page = source.getPage(params.slug);
  if (!page) notFound();

  const { body: MDX, toc } = await page.data.load();

  return (
    <DocsPage toc={toc} tableOfContent={{ style: 'normal' }} footer={{ enabled: false }} breadcrumb={{ enabled: false }}>
      <div className="oc-page-header">
        <div className="oc-eyebrow">{groupOf(page.url)}</div>
        <div className="oc-title-row">
          <DocsTitle>{smart(page.data.title)}</DocsTitle>
          <CopyPage
            markdownUrl={`/llms.mdx${page.url}.md`}
            githubUrl={`https://github.com/${gitConfig.user}/${gitConfig.repo}/blob/${gitConfig.branch}/${gitConfig.dir}/${page.path}`}
          />
        </div>
        {page.data.description ? <DocsDescription>{inlineCode(page.data.description)}</DocsDescription> : null}
      </div>
      <DocsBody>
        <MDX components={getMDXComponents({ a: createRelativeLink(source, page) })} />
      </DocsBody>
    </DocsPage>
  );
}

export async function generateStaticParams() {
  return source.generateParams().filter((p) => p.slug.length > 0);
}

export async function generateMetadata(props: PageProps<'/[...slug]'>): Promise<Metadata> {
  const params = await props.params;
  const page = source.getPage(params.slug);
  if (!page) notFound();
  return { title: page.data.title, description: page.data.description };
}
