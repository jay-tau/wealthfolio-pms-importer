// Imported first by tests/browser/harness.tsx, before React: React's scheduler runs its rendering work
// (all but a discrete event's own updates) from a MessageChannel's port1, which it makes when it loads.
// This wraps every channel so a test can hold that work: a message the port receives while held (one
// already in flight included) waits, and the waiting ones run in order when released. State the page
// has set then waits unrendered, while a click's own updates still render at once: it widens the
// window between a job's result being set and being shown, so a test can act inside it.

const RealChannel = globalThis.MessageChannel;
const setHandler = Object.getOwnPropertyDescriptor(MessagePort.prototype, "onmessage")!.set!;
let held = false;
const waiting: (() => void)[] = [];

globalThis.MessageChannel = class extends RealChannel {
  constructor() {
    super();
    let handler: ((e: MessageEvent) => void) | null = null;
    setHandler.call(this.port1, (e: MessageEvent) => {
      if (held) waiting.push(() => handler?.(e));
      else handler?.(e);
    });
    Object.defineProperty(this.port1, "onmessage", {
      get: () => handler,
      set: (h: ((e: MessageEvent) => void) | null) => {
        handler = h;
      },
    });
  }
};

export const renderGate = {
  hold() {
    held = true;
  },
  release() {
    held = false;
    for (const go of waiting.splice(0)) go();
  },
  held: () => held,
};
