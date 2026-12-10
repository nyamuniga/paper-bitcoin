import { useState, useRef, useCallback, useEffect, useLayoutEffect } from 'react';
import type { RefObject } from 'react';
import { flushSync } from 'react-dom';

interface UseBottomSheetOptions {
  modal?: boolean;
  onClose: () => void;
  dismissThreshold?: number;
  disabled?: boolean;
  panelRef?: RefObject<HTMLElement | null>;
  backdropRef?: RefObject<HTMLElement | null>;
}

const CLOSING_PANEL_TRANSITION = 'transform 280ms cubic-bezier(0.32, 0.72, 0, 1)';
const OPENING_PANEL_TRANSITION = 'transform 320ms cubic-bezier(0.16, 1, 0.3, 1)';
const BACKDROP_TRANSITION = 'opacity 260ms ease';
const POST_SWIPE_RECOVERY_WINDOW_MS = 900;
const POST_SWIPE_CLICK_FALLBACK_DELAY_MS = 50;
const LATE_CLICK_DEDUP_WINDOW_MS = 250;
const TAP_SLOP_PX = 20;
const MAX_TAP_DURATION_MS = 400;
const PANEL_DRAG_SLOP_PX = 6;
const INTERACTIVE_DRAG_IGNORE_SELECTOR = 'button, a, input, textarea, select, [role="button"]';
const FORM_DRAG_IGNORE_SELECTOR = 'input, textarea, select, [contenteditable="true"], [data-no-sheet-drag]';
const CLICKABLE_TARGET_SELECTOR = 'button, a, label, input, textarea, select, [role="button"], [tabindex]';

function getElementFromEventTarget(rawTarget: EventTarget | null): Element | null {
  if (rawTarget instanceof Element) return rawTarget;
  if (rawTarget instanceof Node) return rawTarget.parentElement;
  return null;
}

function hasScrolledAncestor(rawTarget: EventTarget | null, boundary: HTMLElement): boolean {
  let cursor = getElementFromEventTarget(rawTarget);
  while (cursor && cursor !== boundary.parentElement) {
    if (cursor instanceof HTMLElement && cursor.scrollHeight > cursor.clientHeight + 1 && cursor.scrollTop > 0) {
      return true;
    }
    if (cursor === boundary) break;
    cursor = cursor.parentElement;
  }
  return false;
}

let openBottomSheetCount = 0;
let lockedScrollY = 0;
let appliedBodyFixedLock = false;
let cancelPostSwipeRecovery: (() => void) | null = null;

function resolveClickableHtmlElement(rawTarget: EventTarget | null): HTMLElement | null {
  const baseElement = rawTarget instanceof Element
    ? rawTarget
    : rawTarget instanceof Node
    ? rawTarget.parentElement
    : null;
  if (!baseElement) return null;

  const interactive = baseElement.closest(CLICKABLE_TARGET_SELECTOR);
  if (interactive instanceof HTMLElement) {
    return interactive;
  }

  let cursor: Element | null = baseElement;
  while (cursor && !(cursor instanceof HTMLElement)) {
    cursor = cursor.parentElement;
  }
  return cursor;
}

/**
 * Android WebView can suppress synthesized `click` events for ~500ms+ after a
 * downward swipe gesture even after the bottom sheet has unmounted. While
 * active (at most 900ms after a touch pull-down, or until a trusted native
 * click succeeds), if a clean single-finger tap fires `touchstart` -> `touchend`
 * without a native `click` arriving within 50ms, dispatch a single recovery
 * click/focus on the resolved HTMLElement (handling SVG icon children cleanly).
 */
function armPostSwipeTapRecovery() {
  if (typeof document === 'undefined') return;
  cancelPostSwipeRecovery?.();

  interface TapCandidate {
    id: number;
    target: HTMLElement;
    startX: number;
    startY: number;
    startedAt: number;
  }

  let candidate: TapCandidate | null = null;
  let fallbackTimer: ReturnType<typeof setTimeout> | null = null;
  let expireTimer: ReturnType<typeof setTimeout> | null = null;
  let dedupTarget: HTMLElement | null = null;
  let dedupUntil = 0;

  const clearFallback = () => {
    if (fallbackTimer !== null) {
      clearTimeout(fallbackTimer);
      fallbackTimer = null;
    }
  };

  const teardown = () => {
    clearFallback();
    if (expireTimer !== null) {
      clearTimeout(expireTimer);
      expireTimer = null;
    }
    candidate = null;
    dedupTarget = null;
    dedupUntil = 0;
    document.removeEventListener('touchstart', onTouchStart, true);
    document.removeEventListener('touchmove', onTouchMove, true);
    document.removeEventListener('touchend', onTouchEnd, true);
    document.removeEventListener('touchcancel', onTouchCancel, true);
    document.removeEventListener('click', onClick, true);
    if (cancelPostSwipeRecovery === teardown) {
      cancelPostSwipeRecovery = null;
    }
  };

  const onClick = (event: MouseEvent) => {
    if (!event.isTrusted) return;
    // Suppress a late native click on an element we already recovered.
    if (
      dedupTarget &&
      Date.now() < dedupUntil &&
      event.target instanceof Node &&
      dedupTarget.contains(event.target)
    ) {
      event.preventDefault();
      event.stopImmediatePropagation();
      dedupTarget = null;
      return;
    }
    // A trusted native click succeeded; Android WebView is no longer suppressing taps.
    teardown();
  };

  const onTouchStart = (event: TouchEvent) => {
    clearFallback();
    if (event.touches.length !== 1) {
      candidate = null;
      return;
    }
    const element = resolveClickableHtmlElement(event.target);
    if (!element || element.closest('.bottom-sheet-backdrop[data-closing="true"]')) {
      candidate = null;
      return;
    }
    const touch = event.touches[0];
    candidate = {
      id: touch.identifier,
      target: element,
      startX: touch.clientX,
      startY: touch.clientY,
      startedAt: Date.now(),
    };
  };

  const onTouchMove = (event: TouchEvent) => {
    if (!candidate) return;
    if (event.touches.length !== 1) {
      candidate = null;
      return;
    }
    const touch = Array.from(event.touches).find((item) => item.identifier === candidate?.id);
    if (!touch) {
      candidate = null;
      return;
    }
    if (Math.hypot(touch.clientX - candidate.startX, touch.clientY - candidate.startY) > TAP_SLOP_PX) {
      candidate = null;
    }
  };

  const onTouchCancel = () => {
    candidate = null;
    clearFallback();
  };

  const onTouchEnd = (event: TouchEvent) => {
    const active = candidate;
    candidate = null;
    if (!active) return;

    const touch = Array.from(event.changedTouches).find((item) => item.identifier === active.id);
    if (!touch) return;

    const moved = Math.hypot(touch.clientX - active.startX, touch.clientY - active.startY);
    const elapsed = Date.now() - active.startedAt;
    if (moved > TAP_SLOP_PX || elapsed > MAX_TAP_DURATION_MS) return;

    const target = active.target;
    fallbackTimer = setTimeout(() => {
      fallbackTimer = null;
      if (!target.isConnected) return;
      if (target.matches(':disabled') || target.getAttribute('aria-disabled') === 'true') return;
      dedupTarget = target;
      dedupUntil = Date.now() + LATE_CLICK_DEDUP_WINDOW_MS;
      if (
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target instanceof HTMLSelectElement ||
        target.isContentEditable
      ) {
        if (document.activeElement !== target) {
          target.focus();
        }
      }
      target.click();
    }, POST_SWIPE_CLICK_FALLBACK_DELAY_MS);
  };

  document.addEventListener('touchstart', onTouchStart, { capture: true, passive: true });
  document.addEventListener('touchmove', onTouchMove, { capture: true, passive: true });
  document.addEventListener('touchend', onTouchEnd, { capture: true, passive: true });
  document.addEventListener('touchcancel', onTouchCancel, { capture: true, passive: true });
  document.addEventListener('click', onClick, true);
  expireTimer = setTimeout(teardown, POST_SWIPE_RECOVERY_WINDOW_MS);
  cancelPostSwipeRecovery = teardown;
}

export function registerBottomSheetOpen() {
  openBottomSheetCount++;
  if (openBottomSheetCount === 1) {
    lockedScrollY =
      typeof window !== 'undefined'
        ? (window.scrollY || document.documentElement.scrollTop || document.body.scrollTop || 0)
        : 0;
    document.documentElement.classList.add('has-bottom-sheet-open');
    document.body.classList.add('has-bottom-sheet-open');
    // Some WebKit / WKWebView builds reset window.scrollY to 0 when overflow:hidden is
    // toggled on the root scrolling element. Preserve the visual offset if that happens.
    if (lockedScrollY > 0 && typeof window !== 'undefined') {
      const currentY = window.scrollY || document.documentElement.scrollTop || 0;
      if (currentY !== lockedScrollY) {
        document.body.style.position = 'fixed';
        document.body.style.top = `-${lockedScrollY}px`;
        document.body.style.left = '0';
        document.body.style.right = '0';
        document.body.style.width = '100%';
        appliedBodyFixedLock = true;
      }
    }
  }
}

export function registerBottomSheetClose() {
  openBottomSheetCount = Math.max(0, openBottomSheetCount - 1);
  if (openBottomSheetCount === 0) {
    const restoreY = lockedScrollY;
    const wasFixed = appliedBodyFixedLock;
    lockedScrollY = 0;
    appliedBodyFixedLock = false;

    document.documentElement.classList.remove('has-bottom-sheet-open');
    document.body.classList.remove('has-bottom-sheet-open');

    if (wasFixed) {
      document.body.style.position = '';
      document.body.style.top = '';
      document.body.style.left = '';
      document.body.style.right = '';
      document.body.style.width = '';
    }
    if (restoreY > 0 && typeof window !== 'undefined') {
      const currentY = window.scrollY || document.documentElement.scrollTop || 0;
      if (currentY !== restoreY) {
        window.scrollTo(0, restoreY);
      }
    }
  }
}

export function useBottomSheet({
  onClose,
  dismissThreshold = 60,
  disabled = false,
  modal = true,
  panelRef,
  backdropRef,
}: UseBottomSheetOptions) {
  const [isOpen, setIsOpen] = useState(false);
  const [dragY, setDragY] = useState(0);
  const [isDragging, setIsDragging] = useState(false);
  const [isClosing, setIsClosing] = useState(false);

  const startYRef = useRef<number | null>(null);
  const dragYRef = useRef(0);
  const dragFrameRef = useRef<number | null>(null);
  const isLockedRef = useRef(false);
  const closingRef = useRef(false);
  const closeCleanupRef = useRef<(() => void) | null>(null);
  const pointerCleanupRef = useRef<(() => void) | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const currentYRef = useRef(0);
  const startTimeRef = useRef(0);

  const lockScroll = useCallback(() => {
    if (isLockedRef.current) return;
    isLockedRef.current = true;
    registerBottomSheetOpen();
  }, []);

  const unlockScroll = useCallback(() => {
    if (!isLockedRef.current) return;
    isLockedRef.current = false;
    registerBottomSheetClose();
  }, []);

  const cancelDragFrame = useCallback(() => {
    if (dragFrameRef.current !== null) {
      cancelAnimationFrame(dragFrameRef.current);
      dragFrameRef.current = null;
    }
  }, []);

  // Lock background scroll and register active sheet synchronously before paint
  useLayoutEffect(() => {
    if (!modal || isClosing) {
      unlockScroll();
      return;
    }
    lockScroll();
    return () => {
      unlockScroll();
    };
  }, [modal, isClosing, lockScroll, unlockScroll]);

  // Trigger smooth entrance on mount
  useEffect(() => {
    const frame = requestAnimationFrame(() => {
      setIsOpen(true);
    });
    return () => cancelAnimationFrame(frame);
  }, []);

  useEffect(() => () => {
    cancelDragFrame();
    closeCleanupRef.current?.();
    pointerCleanupRef.current?.();
  }, [cancelDragFrame]);

  const closeWithAnimation = useCallback(() => {
    if (disabled || closingRef.current) return;
    closingRef.current = true;
    cancelDragFrame();
    startYRef.current = null;
    dragYRef.current = 0;
    pointerCleanupRef.current?.();

    // Release root scroll/touch lock and disable hit-testing synchronously before
    // the next touch event can reach Android WebView's compositor.
    unlockScroll();
    const backdrop = backdropRef?.current;
    if (backdrop) {
      backdrop.style.pointerEvents = 'none';
      backdrop.style.backdropFilter = 'none';
      backdrop.style.setProperty('-webkit-backdrop-filter', 'none');
      backdrop.style.transition = BACKDROP_TRANSITION;
      backdrop.style.opacity = '0';
    }
    const panel = panelRef?.current;
    if (panel) {
      panel.style.pointerEvents = 'none';
      panel.inert = true;
      panel.style.transition = CLOSING_PANEL_TRANSITION;
      panel.style.transform = 'translate3d(0, 100%, 0)';
    }

    setIsClosing(true);
    setIsDragging(false);

    let finished = false;
    let sawNextTouchStart = false;
    let timer: ReturnType<typeof setTimeout>;
    const cleanup = () => {
      clearTimeout(timer);
      document.removeEventListener('pointerdown', finishOnNonTouchPointerDown, true);
      document.removeEventListener('touchstart', markNextTouchStart, true);
      document.removeEventListener('touchend', finishOnTouchEnd, true);
      document.removeEventListener('keydown', finishBeforeInteraction, true);
      closeCleanupRef.current = null;
    };
    const finish = () => {
      if (finished) return;
      finished = true;
      cleanup();
      onCloseRef.current();
    };
    // Release the owner's "open" state before the next button processes a press,
    // without forcing a synchronous DOM unmount during a touch pointerdown.
    const finishBeforeInteraction = () => flushSync(finish);
    const finishOnNonTouchPointerDown = (event: PointerEvent) => {
      if (event.pointerType === 'touch') return;
      flushSync(finish);
    };
    const markNextTouchStart = (event: TouchEvent) => {
      if (event.target instanceof Node && panelRef?.current?.contains(event.target)) return;
      sawNextTouchStart = true;
    };
    const finishOnTouchEnd = (event: TouchEvent) => {
      if (!sawNextTouchStart) return;
      if (event.target instanceof Node && panelRef?.current?.contains(event.target)) return;
      flushSync(finish);
    };

    document.addEventListener('pointerdown', finishOnNonTouchPointerDown, true);
    document.addEventListener('touchstart', markNextTouchStart, true);
    document.addEventListener('touchend', finishOnTouchEnd, true);
    document.addEventListener('keydown', finishBeforeInteraction, true);
    timer = setTimeout(finish, 280);
    closeCleanupRef.current = cleanup;
  }, [disabled, cancelDragFrame, unlockScroll, backdropRef, panelRef]);

  const resetDragVisuals = useCallback(() => {
    cancelDragFrame();
    dragYRef.current = 0;
    const panel = panelRef?.current;
    if (panel) {
      panel.style.transition = OPENING_PANEL_TRANSITION;
      panel.style.transform = 'translate3d(0, 0, 0)';
      const backdrop = backdropRef?.current;
      if (backdrop) {
        backdrop.style.transition = BACKDROP_TRANSITION;
        backdrop.style.opacity = '1';
      }
      return;
    }
    setIsDragging(false);
    setDragY(0);
  }, [cancelDragFrame, panelRef, backdropRef]);

  const handleStart = useCallback((clientY: number) => {
    if (disabled || closingRef.current) return;
    startYRef.current = clientY;
    currentYRef.current = clientY;
    startTimeRef.current = Date.now();
    dragYRef.current = 0;

    const panel = panelRef?.current;
    if (panel) {
      panel.style.transition = 'none';
      const backdrop = backdropRef?.current;
      if (backdrop) {
        backdrop.style.transition = 'none';
      }
      return;
    }
    setIsDragging(true);
  }, [disabled, panelRef, backdropRef]);

  const handleMove = useCallback((clientY: number) => {
    if (disabled || startYRef.current === null || closingRef.current) return;
    const deltaY = clientY - startYRef.current;
    currentYRef.current = clientY;
    const nextY = Math.max(0, deltaY);
    dragYRef.current = nextY;

    if (panelRef?.current) {
      if (dragFrameRef.current === null) {
        dragFrameRef.current = requestAnimationFrame(() => {
          dragFrameRef.current = null;
          if (closingRef.current) return;
          const y = dragYRef.current;
          const panel = panelRef.current;
          if (panel) {
            panel.style.transform = y > 0 ? `translate3d(0, ${y}px, 0)` : 'translate3d(0, 0, 0)';
          }
          const backdrop = backdropRef?.current;
          if (backdrop) {
            backdrop.style.opacity = y > 0 ? String(Math.max(0.05, 1 - y / 320)) : '1';
          }
        });
      }
      return;
    }
    setDragY(nextY);
  }, [disabled, panelRef, backdropRef]);

  const handleEnd = useCallback((isTouch = false) => {
    if (disabled || startYRef.current === null || closingRef.current) return;
    const deltaY = currentYRef.current - startYRef.current;
    const timeDelta = Date.now() - startTimeRef.current;
    const velocity = timeDelta > 0 ? deltaY / timeDelta : 0;

    startYRef.current = null;

    // Dismiss if pulled past threshold or swiped down quickly (> 0.35 px/ms)
    if (deltaY > dismissThreshold || (deltaY > 20 && velocity > 0.35)) {
      if (isTouch) {
        armPostSwipeTapRecovery();
      }
      closeWithAnimation();
    } else {
      resetDragVisuals();
    }
  }, [disabled, dismissThreshold, closeWithAnimation, resetDragVisuals]);

  const onPointerDown = useCallback(
    (e: React.PointerEvent) => {
      if (disabled || closingRef.current) return;
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      if (e.target instanceof Element && e.target.closest(INTERACTIVE_DRAG_IGNORE_SELECTOR)) return;

      e.stopPropagation();
      pointerCleanupRef.current?.();
      handleStart(e.clientY);

      const pointerId = e.pointerId;
      const isTouch = e.pointerType === 'touch';

      const onPointerMove = (moveEvent: PointerEvent) => {
        if (moveEvent.pointerId !== pointerId) return;
        handleMove(moveEvent.clientY);
      };

      const onPointerUp = (upEvent: PointerEvent) => {
        if (upEvent.pointerId !== pointerId) return;
        cleanup();
        handleEnd(isTouch);
      };

      const onPointerCancel = (cancelEvent: PointerEvent) => {
        if (cancelEvent.pointerId !== pointerId) return;
        cleanup();
        startYRef.current = null;
        resetDragVisuals();
      };

      const cleanup = () => {
        window.removeEventListener('pointermove', onPointerMove);
        window.removeEventListener('pointerup', onPointerUp);
        window.removeEventListener('pointercancel', onPointerCancel);
        pointerCleanupRef.current = null;
      };
      pointerCleanupRef.current = cleanup;

      window.addEventListener('pointermove', onPointerMove);
      window.addEventListener('pointerup', onPointerUp);
      window.addEventListener('pointercancel', onPointerCancel);
    },
    [disabled, handleStart, handleMove, handleEnd, resetDragVisuals]
  );

  // Native-style full-sheet pull-down drag: dragging downward anywhere on the panel
  // (when any scrollable ancestor is at scrollTop === 0) moves and dismisses the sheet.
  useEffect(() => {
    const panel = panelRef?.current;
    if (!panel || disabled) return;

    interface TouchDragState {
      id: number;
      startX: number;
      startY: number;
      target: EventTarget | null;
      locked: 'pending' | 'sheet' | 'content';
    }

    let touchState: TouchDragState | null = null;
    let mouseCleanup: (() => void) | null = null;

    const onPanelTouchStart = (e: TouchEvent) => {
      if (disabled || closingRef.current || e.touches.length !== 1) {
        touchState = null;
        return;
      }
      const el = getElementFromEventTarget(e.target);
      if (
        el &&
        (el.closest('[data-sheet-drag-handle="true"]') || el.closest(FORM_DRAG_IGNORE_SELECTOR))
      ) {
        touchState = null;
        return;
      }
      const touch = e.touches[0];
      touchState = {
        id: touch.identifier,
        startX: touch.clientX,
        startY: touch.clientY,
        target: e.target,
        locked: 'pending',
      };
    };

    const onPanelTouchMove = (e: TouchEvent) => {
      if (!touchState || disabled || closingRef.current) return;
      if (e.touches.length !== 1) {
        if (touchState.locked === 'sheet') {
          startYRef.current = null;
          resetDragVisuals();
        }
        touchState = null;
        return;
      }
      const touch = Array.from(e.touches).find((t) => t.identifier === touchState?.id);
      if (!touch) return;

      if (touchState.locked === 'pending') {
        const dx = touch.clientX - touchState.startX;
        const dy = touch.clientY - touchState.startY;
        if (Math.abs(dx) < PANEL_DRAG_SLOP_PX && Math.abs(dy) < PANEL_DRAG_SLOP_PX) return;

        if (dy > 0 && dy > Math.abs(dx) && !hasScrolledAncestor(touchState.target, panel)) {
          touchState.locked = 'sheet';
          handleStart(touch.clientY);
          if (e.cancelable) e.preventDefault();
        } else {
          touchState.locked = 'content';
        }
        return;
      }

      if (touchState.locked === 'sheet') {
        if (e.cancelable) e.preventDefault();
        handleMove(touch.clientY);
      }
    };

    const onPanelTouchEnd = (e: TouchEvent) => {
      const active = touchState;
      if (!active) return;
      const ended = Array.from(e.changedTouches).some((t) => t.identifier === active.id);
      if (!ended) return;
      touchState = null;
      if (active.locked === 'sheet') {
        handleEnd(true);
      }
    };

    const onPanelTouchCancel = () => {
      const active = touchState;
      touchState = null;
      if (active?.locked === 'sheet') {
        startYRef.current = null;
        resetDragVisuals();
      }
    };

    const onPanelPointerDown = (e: PointerEvent) => {
      if (disabled || closingRef.current) return;
      if (e.pointerType === 'touch' || (e.pointerType === 'mouse' && e.button !== 0)) return;
      const el = getElementFromEventTarget(e.target);
      if (
        el &&
        (el.closest('[data-sheet-drag-handle="true"]') ||
          el.closest(INTERACTIVE_DRAG_IGNORE_SELECTOR) ||
          el.closest(FORM_DRAG_IGNORE_SELECTOR))
      ) {
        return;
      }
      if (hasScrolledAncestor(e.target, panel)) return;

      mouseCleanup?.();
      const pointerId = e.pointerId;
      const startX = e.clientX;
      const startY = e.clientY;
      let locked: 'pending' | 'sheet' | 'content' = 'pending';
      const prevUserSelect = panel.style.userSelect;

      const onMove = (moveEvent: PointerEvent) => {
        if (moveEvent.pointerId !== pointerId) return;
        if (locked === 'pending') {
          const dx = moveEvent.clientX - startX;
          const dy = moveEvent.clientY - startY;
          if (Math.abs(dx) < PANEL_DRAG_SLOP_PX && Math.abs(dy) < PANEL_DRAG_SLOP_PX) return;
          if (dy > 0 && dy > Math.abs(dx) && !hasScrolledAncestor(e.target, panel)) {
            locked = 'sheet';
            panel.style.userSelect = 'none';
            handleStart(moveEvent.clientY);
          } else {
            locked = 'content';
          }
          return;
        }
        if (locked === 'sheet') {
          handleMove(moveEvent.clientY);
        }
      };

      const cleanup = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onCancel);
        if (locked === 'sheet') {
          panel.style.userSelect = prevUserSelect;
        }
        mouseCleanup = null;
      };

      const onUp = (upEvent: PointerEvent) => {
        if (upEvent.pointerId !== pointerId) return;
        const wasSheet = locked === 'sheet';
        cleanup();
        if (wasSheet) handleEnd(false);
      };

      const onCancel = (cancelEvent: PointerEvent) => {
        if (cancelEvent.pointerId !== pointerId) return;
        const wasSheet = locked === 'sheet';
        cleanup();
        if (wasSheet) {
          startYRef.current = null;
          resetDragVisuals();
        }
      };

      mouseCleanup = cleanup;
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onCancel);
    };

    panel.addEventListener('touchstart', onPanelTouchStart, { passive: true });
    panel.addEventListener('touchmove', onPanelTouchMove, { passive: false });
    panel.addEventListener('touchend', onPanelTouchEnd, { passive: true });
    panel.addEventListener('touchcancel', onPanelTouchCancel, { passive: true });
    panel.addEventListener('pointerdown', onPanelPointerDown);

    return () => {
      mouseCleanup?.();
      panel.removeEventListener('touchstart', onPanelTouchStart);
      panel.removeEventListener('touchmove', onPanelTouchMove);
      panel.removeEventListener('touchend', onPanelTouchEnd);
      panel.removeEventListener('touchcancel', onPanelTouchCancel);
      panel.removeEventListener('pointerdown', onPanelPointerDown);
    };
  }, [panelRef, disabled, handleStart, handleMove, handleEnd, resetDragVisuals]);

  // Compute transform:
  // Closed / Closing: 100% off-screen bottom
  // Dragging: follows finger in pixels
  // Open: resting at 0
  const currentTransform = !isOpen || isClosing
    ? 'translate3d(0, 100%, 0)'
    : dragY > 0
    ? `translate3d(0, ${dragY}px, 0)`
    : 'translate3d(0, 0, 0)';

  // Compute transition curve:
  // Dragging: none (instant response)
  // Closing: smooth natural gravity exit (cubic-bezier(0.32, 0.72, 0, 1))
  // Opening / Snapping back: spring easing (cubic-bezier(0.16, 1, 0.3, 1))
  const currentTransition = isDragging
    ? 'none'
    : isClosing
    ? CLOSING_PANEL_TRANSITION
    : OPENING_PANEL_TRANSITION;

  const sheetStyle: React.CSSProperties = {
    transform: currentTransform,
    transition: currentTransition,
    willChange: 'transform',
    pointerEvents: isClosing ? 'none' : undefined,
  };

  const backdropOpacity = !isOpen || isClosing
    ? 0
    : dragY > 0
    ? Math.max(0.05, 1 - dragY / 320)
    : 1;

  const backdropStyle: React.CSSProperties = {
    opacity: backdropOpacity,
    transition: isDragging ? 'none' : BACKDROP_TRANSITION,
    willChange: 'opacity',
    pointerEvents: isClosing ? 'none' : undefined,
    backdropFilter: isClosing ? 'none' : undefined,
    WebkitBackdropFilter: isClosing ? 'none' : undefined,
  };

  const dragHandleProps = disabled
    ? {
        'data-sheet-drag-handle': 'true' as const,
        style: { touchAction: 'auto' as const, userSelect: 'auto' as const },
      }
    : {
        'data-sheet-drag-handle': 'true' as const,
        onPointerDown,
        style: { touchAction: 'none' as const, userSelect: 'none' as const },
      };

  return {
    dragHandleProps,
    sheetStyle,
    backdropStyle,
    isClosing,
    closeWithAnimation,
  };
}
