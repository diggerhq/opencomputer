import { createRoot } from 'react-dom/client'
import '../index.css'
import { Gallery } from './Gallery'
import { twinStates } from './twin-states'

twinStates()
createRoot(document.getElementById('root')!).render(<Gallery />)
