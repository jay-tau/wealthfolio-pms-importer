// Something that goes from the page folds away instead of vanishing: it stays, inert, and closes up
// over FOLD_MS. The motion is drawn with the Web Animations API because the
// add-on ships no stylesheet, and it's skipped where the system asks for less motion.

import { type ReactNode, useLayoutEffect, useRef, useState } from "react";
import { reducedMotion } from "../reduced-motion.ts";

const FOLD_MS = 200;

export function Fold({ show, live, onFolded, children }: {
  show: boolean;
  /** Its `children` show while it folds, too. Otherwise what it last showed stays as it was. */
  live?: boolean;
  /** Called once it has gone: what the caller kept only to fold it can be dropped. */
  onFolded?: () => void;
  children: ReactNode;
}) {
  const box = useRef<HTMLDivElement>(null);
  const last = useRef<ReactNode>(undefined);
  const folded = useRef(onFolded);
  const [there, setThere] = useState(show);
  if (show && !there) setThere(true);
  useLayoutEffect(() => {
    folded.current = onFolded;
    if (show) last.current = children;
  });
  useLayoutEffect(() => {
    const element = box.current;
    if (show || !element) return;
    const gone = () => {
      setThere(false);
      folded.current?.();
    };
    if (reducedMotion()) {
      gone();
      return;
    }
    // The space between it and its neighbours closes with it.
    const gap = element.parentElement ? parseFloat(getComputedStyle(element.parentElement).rowGap) || 0 : 0;
    const motion = element.animate(
      [{ height: `${element.offsetHeight}px`, marginBottom: "0px", opacity: 1 }, { height: "0px", marginBottom: `${-gap}px`, opacity: 0 }],
      { duration: FOLD_MS, easing: "ease-in-out", fill: "forwards" },
    );
    motion.onfinish = gone;
    return () => motion.cancel();
  }, [show]);
  if (!show && !there) return null;
  return (
    <div ref={box} inert={!show} data-folding={show ? undefined : ""} style={show ? undefined : { overflow: "hidden" }}>
      {show || live ? children : last.current}
    </div>
  );
}
