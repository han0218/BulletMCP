import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import App from './App'
import { preventSelection } from './interaction'

document.addEventListener('contextmenu', preventSelection, true)
document.addEventListener('selectstart', preventSelection, true)

createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>)
