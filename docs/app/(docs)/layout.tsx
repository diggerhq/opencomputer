import { DocsLayout } from 'fumadocs-ui/layouts/notebook';
import { getNavTree } from '@/lib/source';
import { Header } from '@/components/header';

export default function Layout({ children }: { children: React.ReactNode }) {
  return (
    <DocsLayout
      tree={getNavTree()}
      nav={{ mode: 'top' }}
      tabs={false}
      sidebar={{ collapsible: false }}
      slots={{ header: Header }}
    >
      {children}
    </DocsLayout>
  );
}
