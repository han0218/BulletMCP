import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import { preventSelection } from './interaction'
import { applyTheme, loadTheme } from './lib/theme'
import { installTouchClickFallback } from './touchClickFallback'

applyTheme(loadTheme())
document.addEventListener('contextmenu', preventSelection, true)
document.addEventListener('selectstart', preventSelection, true)
installTouchClickFallback()

createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>)
