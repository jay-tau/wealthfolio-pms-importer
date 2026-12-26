/** Whether the system asks for less motion. The add-on ships no stylesheet, so what moves asks here. */
export const reducedMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
