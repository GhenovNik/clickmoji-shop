import { useEffect, useRef, type MouseEvent, type PointerEvent, type TouchEvent } from 'react';

const HOLD_MS = 500;
/** A finger that moves further scrolls. */
const SLOP_PX = 10;

/**
 * A long press of one finger (AGE-1980, FR-11). A tap, a scroll, a mouse and the keyboard work as
 * without it. Without `onHold` the element gets no handler at all.
 */
export function useLongPress(onHold: ((element: HTMLElement) => void) | undefined) {
  const start = useRef<{ x: number; y: number; timer: ReturnType<typeof setTimeout> } | null>(null);
  const held = useRef(false);
  const stop = () => {
    if (start.current) clearTimeout(start.current.timer);
    start.current = null;
  };
  useEffect(() => stop, []);
  if (!onHold) return undefined;

  // The browser has a long press of its own: a menu, or the picture that follows the finger.
  const stopBrowser = (event: MouseEvent) => {
    const { pointerType } = event.nativeEvent as globalThis.PointerEvent;
    if (pointerType === 'touch' || start.current || held.current) event.preventDefault();
  };
  return {
    onPointerDown: (event: PointerEvent<HTMLElement>) => {
      stop();
      held.current = false;
      if (event.pointerType !== 'touch' || !event.isPrimary) return;
      const element = event.currentTarget;
      const timer = setTimeout(() => {
        stop();
        held.current = true;
        onHold(element);
      }, HOLD_MS);
      start.current = { x: event.clientX, y: event.clientY, timer };
    },
    onPointerMove: ({ clientX, clientY }: PointerEvent) => {
      if (!start.current) return;
      const { x, y } = start.current;
      if (Math.hypot(clientX - x, clientY - y) > SLOP_PX) stop();
    },
    onPointerUp: stop,
    onPointerCancel: stop,
    // The finger is lifted over the window that has opened. Without this the browser makes a click
    // of it, on whatever lies there now.
    onTouchEnd: (event: TouchEvent) => {
      if (held.current) event.preventDefault();
      held.current = false;
    },
    onContextMenu: stopBrowser,
    onDragStart: stopBrowser,
  };
}
