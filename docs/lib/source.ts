import { llms, loader } from 'fumadocs-core/source';
import type * as PageTree from 'fumadocs-core/page-tree';
import { defineDocs } from 'fumadocs-mdx/macro';
import { applyMdxPreset } from 'fumadocs-mdx/config';
import { remarkMdxMermaid } from 'fumadocs-core/mdx-plugins';
import remarkSmartypants from 'remark-smartypants';
import { pageSchema } from 'fumadocs-core/source/schema';
import config from '../docs.json';
import { docsRoute } from './shared';

// Content stays where Mintlify had it; only the sections in docs.json are pages.
const docs = defineDocs({
  dir: '.',
  docs: {
    schema: pageSchema,
    mdxOptions: applyMdxPreset({
      // Mintlify typesets curly quotes and dashes; so do we.
      remarkPlugins: (v) => [remarkMdxMermaid, ...v, remarkSmartypants],
      rehypeCodeOptions: { themes: { light: 'github-light-default', dark: 'dark-plus' } },
    }),
    files: ['getting-started/**/*.mdx', 'slack/**/*.mdx', 'self-hosting/**/*.mdx', 'api/**/*.mdx', 'reference/**/*.mdx', 'ci/**/*.mdx'],
  },
  meta: { files: [] },
});

export const source = loader(docs.toFumadocsSource(), { baseUrl: docsRoute });

/** The sidebar, built from docs.json's navigation: one heading per group, its pages in order. */
export function getNavTree(): PageTree.Root {
  const children: PageTree.Node[] = [];
  for (const group of config.navigation.groups) {
    children.push({ type: 'separator', name: group.group });
    for (const path of group.pages) {
      const page = source.getPage(path.split('/'));
      if (!page) throw new Error(`docs.json lists ${path}, which has no page`);
      children.push({ type: 'page', name: page.data.title, url: page.url, $id: path });
    }
  }
  return { name: config.name, children };
}

/** First page of the first group: where / lands, as on Mintlify. */
export const homeUrl = '/' + config.navigation.groups[0].pages[0];

export const redirects: { source: string; destination: string }[] = config.redirects ?? [];

export const docsLlms = llms(source, {
  renderPage: async (page) => `# ${page.data.title} (${page.url})\n\n${await page.data.getText('processed')}`,
});
