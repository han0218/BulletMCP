import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import { preventSelection } from './interaction'
import { ensureChineseFontsLoaded } from './lib/fonts'
import { applyLocale, loadLocale } from './lib/i18n'
import { loadConnection } from './lib/storage'
import { applyTheme, loadTheme } from './lib/theme'
import { installTouchClickFallback } from './touchClickFallback'

applyTheme(loadTheme())
applyLocale(loadLocale())
ensureChineseFontsLoaded(loadConnection()?.url)
document.addEventListener('contextmenu', preventSelection, true)
document.addEventListener('selectstart', preventSelection, true)
installTouchClickFallback()

createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>)
