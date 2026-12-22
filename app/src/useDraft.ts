import { useEffect, useRef, useState } from 'react'

export type Draft<T> = {value: T, baseVersion: number}

function readDraft<T>(key: string, isValue: (value: unknown) => value is T): Draft<T> | null {
  try {
    const draft = JSON.parse(localStorage.getItem(key) ?? 'null')
    if (draft && Number.isSafeInteger(draft.baseVersion) && draft.baseVersion >= 0 && isValue(draft.value)) return draft
  } catch { /* Editing remains available when local storage is restricted. */ }
  return null
}

// Each editor is mounted with a key for its server and record.
export function useDraft<T>(key: string, isValue: (value: unknown) => value is T) {
  const [draft, setDraft] = useState(() => readDraft(key, isValue))
  const [storageError, setStorageError] = useState(false)
  const current = useRef(draft)
  const timer = useRef<number | undefined>(undefined)
  const active = useRef(false)

  const write = (value: Draft<T> | null) => {
    try {
      if (value) localStorage.setItem(key, JSON.stringify(value))
      else localStorage.removeItem(key)
      return true
    } catch { return false }
  }
  const flush = () => {
    window.clearTimeout(timer.current)
    if (!current.current) return true
    const success = write(current.current)
    if (active.current) setStorageError(!success)
    return success
  }
  useEffect(() => {
    active.current = true
    const hidden = () => { if (document.visibilityState === 'hidden') flush() }
    const pagehide = () => { flush() }
    document.addEventListener('visibilitychange', hidden)
    window.addEventListener('pagehide', pagehide)
    return () => {
      active.current = false
      flush()
      document.removeEventListener('visibilitychange', hidden)
      window.removeEventListener('pagehide', pagehide)
    }
  }, [key])
  const dirty = draft !== null
  useEffect(() => {
    if (!dirty) return
    const beforeUnload = (event: BeforeUnloadEvent) => {
      flush()
      event.preventDefault()
      event.returnValue = true
    }
    window.addEventListener('beforeunload', beforeUnload)
    return () => window.removeEventListener('beforeunload', beforeUnload)
  }, [dirty,key])

  const edit = (value: T, baseVersion: number) => {
    const next = {value,baseVersion:current.current?.baseVersion ?? baseVersion}
    current.current = next
    setDraft(next)
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(flush, 350)
  }
  const clear = () => {
    window.clearTimeout(timer.current)
    current.current = null
    setDraft(null)
    setStorageError(!write(null))
  }
  const saved = (submitted: Draft<T>, version: number) => {
    if (!active.current) {
      // Another editor may have opened this record while the request was pending.
      try {
        if (localStorage.getItem(key) === JSON.stringify(submitted)) write(null)
      } catch { /* The editor has already closed. */ }
      return
    }
    if (current.current === submitted) clear()
    else if (current.current) {
      current.current = {...current.current,baseVersion:version}
      setDraft(current.current)
      flush()
    }
  }
  const latest = () => current.current
  return {draft,edit,clear,saved,flush,latest,storageError}
}
