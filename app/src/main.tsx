import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import { preventSelection } from './interaction'
import { installTouchClickFallback } from './touchClickFallback'

document.addEventListener('contextmenu', preventSelection, true)
document.addEventListener('selectstart', preventSelection, true)
installTouchClickFallback()

createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>)
