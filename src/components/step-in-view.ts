// Keeps the page's current step in view (spec §8). A step can end far down a long page (Confirm all is under
// a line for every security) and the next one start far above it, or below what's left: without
// this the window stays wherever the browser leaves it, on whatever is there now.

import { type RefObject, useCallback, useEffect, useLayoutEffect, useRef } from "react";

/** How much of a step has to be on screen for it to count as in view: a check's notice, heading, verdict and Import, in a narrow window too. */
const ENOUGH = 300;

/**
 * Runs `heard` at whatever the user does with the page: what waits to move the window or the focus for them gives way to
 * it. (A click comes without the others from a screen reader.) It's heard before what the user presses acts, so that can start the wait.
 */
export function onUserInput(heard: () => void): () => void {
  const inputs = ["wheel", "touchmove", "pointerdown", "keydown", "click"] as const;
  for (const type of inputs) window.addEventListener(type, heard, { capture: true, passive: true });
  return () => { for (const type of inputs) window.removeEventListener(type, heard, { capture: true }); };
}

export interface StepInView {
  /** The user's own action there ends the step: what follows is brought into view, until a step rests or the user does something else. */
  follow: () => void;
  /** As `follow`, but only when the step is on screen: for one that ends some time after what the user did, who may have left it. */
  followIfSeen: () => void;
}

/**
 * @param step the element every step shows in
 * @param stage what it shows: another value, another step
 * @param rests that step waits for the user, so it's the last one brought into view
 */
export function useStepInView(step: RefObject<HTMLElement | null>, stage: string, rests: boolean): StepInView {
  const following = useRef(false);
  useEffect(() => onUserInput(() => { following.current = false; }), []);
  useLayoutEffect(() => {
    const element = step.current;
    if (!following.current || !element) return;
    if (rests) following.current = false;
    const { top, height } = element.getBoundingClientRect();
    if (top < 0 || top + Math.min(height, ENOUGH) > window.innerHeight) element.scrollIntoView({ block: "start" });
    // What had the focus went with the last step. (Never taken from Wealthfolio's own page, outside this frame.)
    if (document.hasFocus() && (!document.activeElement || document.activeElement === document.body)) element.focus({ preventScroll: true });
  }, [step, stage, rests]);
  const follow = useCallback(() => { following.current = true; }, []);
  const followIfSeen = useCallback(() => {
    const box = step.current?.getBoundingClientRect();
    if (box && box.bottom > 0 && box.top < window.innerHeight) following.current = true;
  }, [step]);
  return { follow, followIfSeen };
}

/**
 * Keeps what follows the step in the page where it is in the window, for a change made there that ends with a step taller
 * or shorter than the last. Call what it returns just before that step is set: the window follows by however far that
 * moved it, which counts what the browser itself made of a page that got shorter. If none of it is in the window by
 * then, the user has left it, and stays where they went.
 */
export function usePlaceBelow(step: RefObject<HTMLElement | null>): () => void {
  const place = useRef<number>(undefined);
  const below = useCallback(() => step.current?.nextElementSibling?.getBoundingClientRect(), [step]);
  useLayoutEffect(() => {
    const box = place.current === undefined ? undefined : below();
    if (box) window.scrollBy(0, box.top - place.current!);
    place.current = undefined;
  });
  return useCallback(() => {
    const box = below();
    place.current = box && box.top < window.innerHeight && box.bottom > 0 ? box.top : undefined;
  }, [below]);
}
