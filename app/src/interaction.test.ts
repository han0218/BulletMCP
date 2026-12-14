import { expect, it } from 'vitest'
import { preventSelection } from './interaction'

it.each(['contextmenu', 'selectstart'])('allows %s only inside editors', type => {
  const host = document.createElement('div')
  host.innerHTML = '<button>Task</button><input type="password"><textarea></textarea><div contenteditable="true"><span>Title</span></div>'
  host.addEventListener(type, preventSelection, true)
  for (const element of host.querySelectorAll('button,input,textarea,span')) {
    const allowed = element.dispatchEvent(new Event(type, {bubbles:true,cancelable:true}))
    expect(allowed).toBe(!element.matches('button'))
  }
})
