import { renderToStaticMarkup } from 'react-dom/server'
import { WorkSkeleton } from './work-skeleton'

// Read by the build alone (scripts/first-paint.ts): the outline the HTML carries.
export const html = renderToStaticMarkup(<WorkSkeleton wait="me" />)
