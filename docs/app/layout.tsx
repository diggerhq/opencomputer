import type { Metadata } from 'next';
import { Provider } from '@/components/provider';
import { Inter, Newsreader, Geist_Mono } from 'next/font/google';
import './global.css';

const inter = Inter({ subsets: ['latin'], variable: '--font-inter' });
const newsreader = Newsreader({ subsets: ['latin'], weight: ['500', '600'], variable: '--font-newsreader' });
const geistMono = Geist_Mono({ subsets: ['latin'], weight: ['400', '500'], variable: '--font-geist-mono' });

export const metadata: Metadata = {
  title: { default: 'OpenComputer', template: '%s - OpenComputer' },
  description: 'Cloud sandboxes for running AI agents',
  icons: { icon: '/images/favicon-docs.svg' },
};

export default function Layout({ children }: LayoutProps<'/'>) {
  return (
    <html lang="en" className={`${inter.variable} ${newsreader.variable} ${geistMono.variable}`} suppressHydrationWarning>
      <body className="flex flex-col min-h-screen">
        <Provider>{children}</Provider>
      </body>
    </html>
  );
}
