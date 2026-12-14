const editable = 'input, textarea, [contenteditable="true"]'

export function preventSelection(event: Event) {
  const target = event.target
  const element = target instanceof Element ? target : target instanceof Node ? target.parentElement : null
  if (!element?.closest(editable)) event.preventDefault()
}
