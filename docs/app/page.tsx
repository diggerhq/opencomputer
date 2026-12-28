import { redirect } from 'next/navigation';
import { homeUrl } from '@/lib/source';

export default function Home() {
  redirect(homeUrl);
}
