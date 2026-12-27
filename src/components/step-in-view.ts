// Keeps the page's current step in view (spec §8). A step can end far down a long page (Confirm all is under
// a line for every security) and the next one start far above it, or below what's left: without
// this the window stays wherever the browser leaves it, on whatever is there now.

import { type RefObject, useCallback, useEffect, useLayoutEffect, useRef } from "react";

/** How much of a step has to be on screen for it to count as in view: its first lines and its button. */
const ENOUGH = 240;

export interface StepInView {
  /** The step on screen was ended by the user's own action there: what follows is brought into view, until a step rests or the user does something else. */
  follow: () => void;
  /** As `follow`, but only when the step is on screen: for one that ended by itself. */
  followIfSeen: () => void;
}

/**
 * @param step the element every step shows in
 * @param stage what it shows: another value, another step
 * @param rests that step waits for the user, so it's the last one brought into view
 */
export function useStepInView(step: RefObject<HTMLElement | null>, stage: string, rests: boolean): StepInView {
  const following = useRef(false);
  useEffect(() => {
    const stop = () => { following.current = false; };
    const own = ["wheel", "touchmove", "pointerdown", "keydown"] as const;
    for (const type of own) window.addEventListener(type, stop, { capture: true, passive: true });
    return () => { for (const type of own) window.removeEventListener(type, stop, { capture: true }); };
  }, []);
  useLayoutEffect(() => {
    const element = step.current;
    if (!following.current || !element) return;
    if (rests) following.current = false;
    const { top, height } = element.getBoundingClientRect();
    if (top < 0 || top + Math.min(height, ENOUGH) > window.innerHeight) element.scrollIntoView({ block: "start" });
    // What had the focus went with the last step.
    if (!document.activeElement || document.activeElement === document.body) element.focus({ preventScroll: true });
  }, [step, stage, rests]);
  const follow = useCallback(() => { following.current = true; }, []);
  const followIfSeen = useCallback(() => {
    const box = step.current?.getBoundingClientRect();
    if (box && box.bottom > 0 && box.top < window.innerHeight) following.current = true;
  }, [step]);
  return { follow, followIfSeen };
}
