import { Platform } from "react-native";

interface PointerDrag {
  start(event: PointerEvent): boolean;
  move(delta: number, event: PointerEvent): void;
  release(delta: number, event: PointerEvent): void;
  cancel(): void;
}

export function attachPointerDrag(view: unknown, drag: PointerDrag, threshold = 0) {
  if (Platform.OS !== "web" || typeof HTMLElement === "undefined" || !(view instanceof HTMLElement))
    return;

  const element = view;
  const document = element.ownerDocument;
  const window = document.defaultView;
  const previousTouchAction = element.style.touchAction;
  if (!threshold) element.style.touchAction = "none";
  let active: { pointer: number; startX: number; startY: number; moving: boolean } | undefined;

  let suppressClick = false;

  function clear() {
    const pointer = active?.pointer;
    active = undefined;
    if (pointer !== undefined && element.hasPointerCapture(pointer))
      element.releasePointerCapture(pointer);
  }

  function cancel() {
    if (!active) return;
    clear();
    drag.cancel();
  }

  function start(event: PointerEvent) {
    if (active || !event.isPrimary || event.button !== 0) return;
    suppressClick = false;
    if (!drag.start(event)) return;
    if (!threshold) event.preventDefault();
    active = {
      pointer: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      moving: !threshold,
    };
    if (!threshold) element.setPointerCapture(event.pointerId);
  }

  function move(event: PointerEvent) {
    if (active?.pointer !== event.pointerId) return;
    if (!active.moving) {
      if (Math.hypot(event.clientX - active.startX, event.clientY - active.startY) < threshold)
        return;
      active.moving = true;
      suppressClick = true;
      element.setPointerCapture(event.pointerId);
    }
    event.preventDefault();
    drag.move(event.clientY - active.startY, event);
  }

  function release(event: PointerEvent) {
    if (active?.pointer !== event.pointerId) return;
    const { moving, startY } = active;
    clear();
    if (moving) drag.release(event.clientY - startY, event);
    else drag.cancel();
  }

  function click(event: MouseEvent) {
    if (!suppressClick || !event.detail) return;
    suppressClick = false;
    event.preventDefault();
    event.stopPropagation();
  }

  function cancelPointer(event: PointerEvent) {
    // A touch starts with implicit capture on the card. Its loss bubbles here
    // when the canvas takes over the drag, before the canvas receives capture.
    if (event.type === "lostpointercapture" && event.target !== element) return;
    if (active?.pointer === event.pointerId) cancel();
  }

  function keydown(event: KeyboardEvent) {
    if (!active || event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    cancel();
  }

  if (threshold) element.addEventListener("click", click, true);
  element.addEventListener("pointerdown", start);
  document.addEventListener("pointermove", move);
  document.addEventListener("pointerup", release);
  element.addEventListener("pointercancel", cancelPointer);
  element.addEventListener("lostpointercapture", cancelPointer);
  document.addEventListener("keydown", keydown, true);
  window?.addEventListener("blur", cancel);
  return () => {
    cancel();
    if (!threshold) element.style.touchAction = previousTouchAction;
    if (threshold) element.removeEventListener("click", click, true);
    element.removeEventListener("pointerdown", start);
    document.removeEventListener("pointermove", move);
    document.removeEventListener("pointerup", release);
    element.removeEventListener("pointercancel", cancelPointer);
    element.removeEventListener("lostpointercapture", cancelPointer);
    document.removeEventListener("keydown", keydown, true);
    window?.removeEventListener("blur", cancel);
  };
}
