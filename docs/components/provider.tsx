'use client';
import SearchDialog from '@/components/search';
import { RootProvider } from 'fumadocs-ui/provider/next';
import { type ReactNode } from 'react';

export function Provider({ children }: { children: ReactNode }) {
  // Light by default, as docs.json's appearance.default
  return (
    <RootProvider search={{ SearchDialog }} theme={{ defaultTheme: 'light', enableSystem: false }}>
      {children}
    </RootProvider>
  );
}
