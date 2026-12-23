import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { cancelTouchClickFallback, installTouchClickFallback } from './touchClickFallback'

function touchPointer(target: EventTarget, type: string, x = 20, y = 20, pointerId = 1) {
  const event = new PointerEvent(type, {
    pointerId,
    pointerType: 'touch',
    isPrimary: true,
    button: 0,
    clientX: x,
    clientY: y,
    bubbles: true,
    cancelable: true,
  })
  target.dispatchEvent(event)
  return event
}

let cleanup: (() => void) | undefined

beforeEach(() => {
  vi.useFakeTimers()
  document.body.innerHTML = ''
  cleanup = installTouchClickFallback()
})

afterEach(() => {
  cleanup?.()
  cleanup = undefined
  document.body.innerHTML = ''
  vi.useRealTimers()
})

it('triggers a fallback click once when a touch tap produces pointerdown+pointerup without native click, and dedupes late native click', () => {
  const fab = document.createElement('button')
  fab.className = 'add-button'
  document.body.appendChild(fab)
  const onClick = vi.fn()
  fab.addEventListener('click', onClick)

  touchPointer(fab, 'pointerdown', 100, 100, 3)
  touchPointer(fab, 'pointerup', 100, 100, 3)
  expect(onClick).not.toHaveBeenCalled()

  vi.advanceTimersByTime(100)
  expect(onClick).toHaveBeenCalledTimes(1)

  // Late native click within 400ms must be deduped
  const late = new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 })
  fab.dispatchEvent(late)
  expect(onClick).toHaveBeenCalledTimes(1)
  expect(late.defaultPrevented).toBe(true)
})

it('cancels the fallback timer immediately when the browser dispatches a normal native click', () => {
  const btn = document.createElement('button')
  document.body.appendChild(btn)
  const onClick = vi.fn()
  btn.addEventListener('click', onClick)

  touchPointer(btn, 'pointerdown', 20, 20, 4)
  touchPointer(btn, 'pointerup', 21, 20, 4)
  btn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }))
  vi.advanceTimersByTime(200)

  expect(onClick).toHaveBeenCalledTimes(1)
})

it('triggers fallback for swipe-actions buttons even when pointer handlers stopPropagation, and dedupes late native click', () => {
  const swipeWrap = document.createElement('div')
  swipeWrap.className = 'swipe-actions'
  const swipeBtn = document.createElement('button')
  swipeBtn.addEventListener('pointerdown', event => event.stopPropagation())
  swipeBtn.addEventListener('pointerup', event => event.stopPropagation())
  swipeWrap.appendChild(swipeBtn)
  document.body.appendChild(swipeWrap)

  const onSwipeClick = vi.fn()
  swipeBtn.addEventListener('click', onSwipeClick)

  touchPointer(swipeBtn, 'pointerdown', 10, 10, 1)
  touchPointer(swipeBtn, 'pointerup', 11, 10, 1)
  expect(onSwipeClick).not.toHaveBeenCalled()

  vi.advanceTimersByTime(100)
  expect(onSwipeClick).toHaveBeenCalledTimes(1)

  const late = new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 })
  swipeBtn.dispatchEvent(late)
  expect(onSwipeClick).toHaveBeenCalledTimes(1)
  expect(late.defaultPrevented).toBe(true)
})

it('skips fallback for inert containers, large movement, pointercancel, scroll, mouse events and explicit gesture cancellation', () => {
  const inertWrap = document.createElement('div')
  inertWrap.className = 'swipe-actions'
  inertWrap.setAttribute('inert', '')
  const inertBtn = document.createElement('button')
  inertWrap.appendChild(inertBtn)
  const navBtn = document.createElement('button')
  document.body.append(inertWrap, navBtn)

  const onInertClick = vi.fn()
  const onNavClick = vi.fn()
  inertBtn.addEventListener('click', onInertClick)
  navBtn.addEventListener('click', onNavClick)

  // inert swipe-actions button must be skipped
  touchPointer(inertBtn, 'pointerdown', 10, 10, 1)
  touchPointer(inertBtn, 'pointerup', 10, 10, 1)
  vi.advanceTimersByTime(150)
  expect(onInertClick).not.toHaveBeenCalled()

  // Movement > 12px
  touchPointer(navBtn, 'pointerdown', 10, 10, 2)
  touchPointer(navBtn, 'pointerup', 30, 10, 2)
  vi.advanceTimersByTime(150)
  expect(onNavClick).not.toHaveBeenCalled()

  // pointercancel
  touchPointer(navBtn, 'pointerdown', 10, 10, 3)
  touchPointer(navBtn, 'pointercancel', 10, 10, 3)
  touchPointer(navBtn, 'pointerup', 10, 10, 3)
  vi.advanceTimersByTime(150)
  expect(onNavClick).not.toHaveBeenCalled()

  // scroll cancels pending fallback
  touchPointer(navBtn, 'pointerdown', 10, 10, 4)
  touchPointer(navBtn, 'pointerup', 10, 10, 4)
  window.dispatchEvent(new Event('scroll'))
  vi.advanceTimersByTime(150)
  expect(onNavClick).not.toHaveBeenCalled()

  // explicit cancelTouchClickFallback (from swipe/drag)
  touchPointer(navBtn, 'pointerdown', 10, 10, 5)
  touchPointer(navBtn, 'pointerup', 10, 10, 5)
  cancelTouchClickFallback()
  vi.advanceTimersByTime(150)
  expect(onNavClick).not.toHaveBeenCalled()

  // mouse pointerType ignored
  navBtn.dispatchEvent(new PointerEvent('pointerdown', { pointerId: 6, pointerType: 'mouse', button: 0, bubbles: true }))
  navBtn.dispatchEvent(new PointerEvent('pointerup', { pointerId: 6, pointerType: 'mouse', button: 0, bubbles: true }))
  vi.advanceTimersByTime(150)
  expect(onNavClick).not.toHaveBeenCalled()
})

it('handles a second real tap + native click within 400ms after a fallback click with strictly 2 total executions', () => {
  const btn = document.createElement('button')
  document.body.appendChild(btn)
  const onClick = vi.fn()
  btn.addEventListener('click', onClick)

  // First tap falls back (no native click) -> 1 execution, 1 dedupe token owed
  touchPointer(btn, 'pointerdown', 20, 20, 1)
  touchPointer(btn, 'pointerup', 20, 20, 1)
  vi.advanceTimersByTime(100)
  expect(onClick).toHaveBeenCalledTimes(1)

  // Second real tap 150ms later (within 400ms): first native click arriving is
  // indistinguishable from a late click from tap 1, so it consumes the dedupe token
  // while tap 2's fallback timer stays alive and completes tap 2 -> strictly 2 executions.
  vi.advanceTimersByTime(150)
  touchPointer(btn, 'pointerdown', 20, 20, 2)
  touchPointer(btn, 'pointerup', 20, 20, 2)
  const secondNative = new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 })
  btn.dispatchEvent(secondNative)
  expect(secondNative.defaultPrevented).toBe(true)
  expect(onClick).toHaveBeenCalledTimes(1)

  vi.advanceTimersByTime(100)
  expect(onClick).toHaveBeenCalledTimes(2)
})

it('flushes the first pending fallback click when a second tap starts within 100ms with no native clicks', () => {
  const btn = document.createElement('button')
  document.body.appendChild(btn)
  const onClick = vi.fn()
  btn.addEventListener('click', onClick)

  // First tap completes without native click; timer (100ms) is still pending
  touchPointer(btn, 'pointerdown', 20, 20, 1)
  touchPointer(btn, 'pointerup', 20, 20, 1)
  vi.advanceTimersByTime(50)
  expect(onClick).not.toHaveBeenCalled()

  // Second tap starts 50ms later -> flushes first tap immediately
  touchPointer(btn, 'pointerdown', 20, 20, 2)
  expect(onClick).toHaveBeenCalledTimes(1)

  // Second tap completes without native click -> fires after 100ms
  touchPointer(btn, 'pointerup', 20, 20, 2)
  vi.advanceTimersByTime(99)
  expect(onClick).toHaveBeenCalledTimes(1)
  vi.advanceTimersByTime(1)
  expect(onClick).toHaveBeenCalledTimes(2)
})

it('intercepts tap 1 late click arriving BEFORE tap 2 pointerup, while still allowing tap 2 native click', () => {
  const btn = document.createElement('button')
  document.body.appendChild(btn)
  const onClick = vi.fn()
  btn.addEventListener('click', onClick)

  // Tap 1 falls back at 100ms
  touchPointer(btn, 'pointerdown', 20, 20, 1)
  touchPointer(btn, 'pointerup', 20, 20, 1)
  vi.advanceTimersByTime(100)
  expect(onClick).toHaveBeenCalledTimes(1)

  // Tap 2 starts (pointerdown), then tap 1's late native click arrives -> intercepted
  vi.advanceTimersByTime(50)
  touchPointer(btn, 'pointerdown', 20, 20, 2)
  const lateTap1 = new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 })
  btn.dispatchEvent(lateTap1)
  expect(lateTap1.defaultPrevented).toBe(true)
  expect(onClick).toHaveBeenCalledTimes(1)

  // Tap 2 finishes (pointerup) -> dedupe token already consumed -> tap 2 native click passes through
  touchPointer(btn, 'pointerup', 20, 20, 2)
  const nativeTap2 = new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 })
  btn.dispatchEvent(nativeTap2)
  expect(nativeTap2.defaultPrevented).toBe(false)
  expect(onClick).toHaveBeenCalledTimes(2)

  vi.advanceTimersByTime(200)
  expect(onClick).toHaveBeenCalledTimes(2)
})

it('intercepts tap 1 late click arriving AFTER tap 2 pointerup (blocker regression), executing strictly 2 times with or without tap 2 native click', () => {
  const btn = document.createElement('button')
  document.body.appendChild(btn)
  const onClick = vi.fn()
  btn.addEventListener('click', onClick)

  // Case A: late tap 1 after tap 2 pointerup, followed by tap 2 native click
  touchPointer(btn, 'pointerdown', 20, 20, 1)
  touchPointer(btn, 'pointerup', 20, 20, 1)
  vi.advanceTimersByTime(100)
  expect(onClick).toHaveBeenCalledTimes(1)

  vi.advanceTimersByTime(30)
  touchPointer(btn, 'pointerdown', 20, 20, 2)
  touchPointer(btn, 'pointerup', 20, 20, 2)
  const lateTap1 = new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 })
  btn.dispatchEvent(lateTap1)
  expect(lateTap1.defaultPrevented).toBe(true)
  expect(onClick).toHaveBeenCalledTimes(1)

  const nativeTap2 = new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 })
  btn.dispatchEvent(nativeTap2)
  expect(nativeTap2.defaultPrevented).toBe(false)
  expect(onClick).toHaveBeenCalledTimes(2)

  vi.advanceTimersByTime(200)
  expect(onClick).toHaveBeenCalledTimes(2)

  // Case B: late tap 1 after tap 2 pointerup, and tap 2 native click is dropped -> fallback completes tap 2
  onClick.mockClear()
  vi.advanceTimersByTime(500)
  touchPointer(btn, 'pointerdown', 20, 20, 3)
  touchPointer(btn, 'pointerup', 20, 20, 3)
  vi.advanceTimersByTime(100)
  expect(onClick).toHaveBeenCalledTimes(1)

  vi.advanceTimersByTime(30)
  touchPointer(btn, 'pointerdown', 20, 20, 4)
  touchPointer(btn, 'pointerup', 20, 20, 4)
  const lateTap3 = new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 })
  btn.dispatchEvent(lateTap3)
  expect(lateTap3.defaultPrevented).toBe(true)
  expect(onClick).toHaveBeenCalledTimes(1)

  vi.advanceTimersByTime(100)
  expect(onClick).toHaveBeenCalledTimes(2)
})

it('flushes tap 1 with dedupe on rapid (<100ms) tap 2 so a late click arriving AFTER tap 2 pointerup cannot cause a 3rd invocation', () => {
  const btn = document.createElement('button')
  document.body.appendChild(btn)
  const onClick = vi.fn()
  btn.addEventListener('click', onClick)

  // Tap 1 finishes with no native click yet (100ms timer still pending)
  touchPointer(btn, 'pointerdown', 20, 20, 1)
  touchPointer(btn, 'pointerup', 20, 20, 1)
  vi.advanceTimersByTime(50)
  expect(onClick).not.toHaveBeenCalled()

  // Tap 2 pointerdown flushes tap 1 WITH dedupe enabled
  touchPointer(btn, 'pointerdown', 20, 20, 2)
  expect(onClick).toHaveBeenCalledTimes(1)

  // Tap 2 finishes BEFORE tap 1's late native click arrives
  touchPointer(btn, 'pointerup', 20, 20, 2)

  // Tap 1's late native click arrives AFTER tap 2 pointerup -> MUST still be blocked
  const lateTap1 = new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 })
  btn.dispatchEvent(lateTap1)
  expect(lateTap1.defaultPrevented).toBe(true)
  expect(onClick).toHaveBeenCalledTimes(1)

  // Tap 2's fallback timer was preserved and fires strictly once (total strictly 2)
  vi.advanceTimersByTime(100)
  expect(onClick).toHaveBeenCalledTimes(2)

  // And if tap 2's own native click arrives right after lateTap1 instead, total is still strictly 2
  onClick.mockClear()
  vi.advanceTimersByTime(500)
  touchPointer(btn, 'pointerdown', 20, 20, 3)
  touchPointer(btn, 'pointerup', 20, 20, 3)
  vi.advanceTimersByTime(40)
  touchPointer(btn, 'pointerdown', 20, 20, 4)
  expect(onClick).toHaveBeenCalledTimes(1)
  touchPointer(btn, 'pointerup', 20, 20, 4)
  const lateTap3 = new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 })
  btn.dispatchEvent(lateTap3)
  expect(lateTap3.defaultPrevented).toBe(true)
  const nativeTap4 = new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 })
  btn.dispatchEvent(nativeTap4)
  expect(nativeTap4.defaultPrevented).toBe(false)
  expect(onClick).toHaveBeenCalledTimes(2)
  vi.advanceTimersByTime(200)
  expect(onClick).toHaveBeenCalledTimes(2)
})

it('flushes a dedupe-compensated tap on button A before pressing another button B within 100ms, preserving order and preventing lost clicks', () => {
  const order: string[] = []
  const btnA = document.createElement('button')
  const btnB = document.createElement('button')
  document.body.append(btnA, btnB)
  const onClickA = vi.fn(() => { order.push('A') })
  const onClickB = vi.fn(() => {
    order.push('B')
    // Simulate B unmounting A (e.g. closing a panel or navigating)
    btnA.remove()
  })
  btnA.addEventListener('click', onClickA)
  btnB.addEventListener('click', onClickB)

  // 1. Tap 1 on A falls back at 100ms -> 1 execution, 1 dedupe token for A
  touchPointer(btnA, 'pointerdown', 10, 10, 1)
  touchPointer(btnA, 'pointerup', 10, 10, 1)
  vi.advanceTimersByTime(100)
  expect(onClickA).toHaveBeenCalledTimes(1)

  // 2. Tap 2 on A within 400ms receives a real native click -> absorbed to pay dedupe token,
  //    promoting A's tap into a protected compensation
  vi.advanceTimersByTime(100)
  touchPointer(btnA, 'pointerdown', 10, 10, 2)
  touchPointer(btnA, 'pointerup', 10, 10, 2)
  const clickA2 = new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 })
  btnA.dispatchEvent(clickA2)
  expect(clickA2.defaultPrevented).toBe(true)
  expect(onClickA).toHaveBeenCalledTimes(1)

  // 3. Within 100ms (30ms later), user taps button B -> A's compensation flushes synchronously
  //    BEFORE B executes (even though B removes A!)
  vi.advanceTimersByTime(30)
  touchPointer(btnB, 'pointerdown', 50, 10, 3)
  expect(onClickA).toHaveBeenCalledTimes(2)
  touchPointer(btnB, 'pointerup', 50, 10, 3)
  btnB.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }))
  expect(onClickB).toHaveBeenCalledTimes(1)
  expect(order).toEqual(['A', 'A', 'B'])

  // 4. Even if another late click for A arrives within 400ms, it is deduped (never 3x)
  vi.advanceTimersByTime(200)
  expect(onClickA).toHaveBeenCalledTimes(2)
  expect(onClickB).toHaveBeenCalledTimes(1)
})

it('preserves a dedupe-compensated tap across scroll, pointercancel, blur and cancelTouchClickFallback', () => {
  const cases: Array<() => void> = [
    () => window.dispatchEvent(new Event('scroll')),
    () => touchPointer(document.body, 'pointercancel', 10, 10, 99),
    () => window.dispatchEvent(new Event('blur')),
    () => cancelTouchClickFallback(),
  ]

  for (const triggerCancel of cases) {
    document.body.innerHTML = ''
    const btn = document.createElement('button')
    document.body.appendChild(btn)
    const onClick = vi.fn()
    btn.addEventListener('click', onClick)

    // Tap 1 falls back at 100ms
    touchPointer(btn, 'pointerdown', 20, 20, 1)
    touchPointer(btn, 'pointerup', 20, 20, 1)
    vi.advanceTimersByTime(100)
    expect(onClick).toHaveBeenCalledTimes(1)

    // Tap 2 native click is absorbed by dedupe -> promoted to compensation
    vi.advanceTimersByTime(80)
    touchPointer(btn, 'pointerdown', 20, 20, 2)
    touchPointer(btn, 'pointerup', 20, 20, 2)
    const absorbed = new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 })
    btn.dispatchEvent(absorbed)
    expect(absorbed.defaultPrevented).toBe(true)
    expect(onClick).toHaveBeenCalledTimes(1)

    // Cancel event fires within 100ms -> must NOT drop the compensated tap
    vi.advanceTimersByTime(40)
    triggerCancel()

    // Remaining 60ms completes the compensated tap (strictly 2 executions)
    vi.advanceTimersByTime(60)
    expect(onClick).toHaveBeenCalledTimes(2)

    // Advance past dedupe TTL before next subcase
    vi.advanceTimersByTime(500)
  }
})

it('flushes an unconfirmed tap on A before pressing B within 100ms even when A still owes a dedupe token, and dedupes any late click for A', () => {
  const btnA = document.createElement('button')
  const btnB = document.createElement('button')
  document.body.append(btnA, btnB)
  const onClickA = vi.fn()
  const onClickB = vi.fn()
  btnA.addEventListener('click', onClickA)
  btnB.addEventListener('click', onClickB)

  // Tap 1 on A falls back at 100ms -> 1 execution, 1 dedupe token for A
  touchPointer(btnA, 'pointerdown', 10, 10, 1)
  touchPointer(btnA, 'pointerup', 10, 10, 1)
  vi.advanceTimersByTime(100)
  expect(onClickA).toHaveBeenCalledTimes(1)

  // Tap 2 on A completes pointerup; browser has not dispatched click yet
  vi.advanceTimersByTime(50)
  touchPointer(btnA, 'pointerdown', 10, 10, 2)
  touchPointer(btnA, 'pointerup', 10, 10, 2)

  // 20ms later, user presses B -> A's tap 2 flushes synchronously with dedupe
  vi.advanceTimersByTime(20)
  touchPointer(btnB, 'pointerdown', 50, 10, 3)
  expect(onClickA).toHaveBeenCalledTimes(2)

  // Tap 2's delayed native click on A arrives after B's pointerdown -> absorbed by dedupe
  const delayedClickA = new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 })
  btnA.dispatchEvent(delayedClickA)
  expect(delayedClickA.defaultPrevented).toBe(true)
  expect(onClickA).toHaveBeenCalledTimes(2)

  // B completes normally
  touchPointer(btnB, 'pointerup', 50, 10, 3)
  btnB.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }))
  expect(onClickB).toHaveBeenCalledTimes(1)

  vi.advanceTimersByTime(200)
  expect(onClickA).toHaveBeenCalledTimes(2)
  expect(onClickB).toHaveBeenCalledTimes(1)
})
