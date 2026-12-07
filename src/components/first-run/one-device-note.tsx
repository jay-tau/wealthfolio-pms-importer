// The one-device note (spec §7.2, §8 step 2): shown with the account question, once per client. It
// says what holds: nothing coordinates two devices; tabs on one device are kept apart by the tab
// rule (every write right after a re-read of what it depends on), which on Wealthfolio 3.13.1 (whose
// add-on iframe can't use Web Locks) leaves one call's window, so it says "stops", not "safe".

export const ONE_DEVICE_NOTE = "Import into this account from one device only.";
export const OTHER_TABS =
  "On this device, the add-on re-reads what it's about to change right before every write and stops if another tab changed it; only a change made at that same moment can slip past.";

export function OneDeviceNote() {
  return (
    <p role="note" className="text-muted-foreground text-sm">
      {ONE_DEVICE_NOTE} Two devices importing into one account at once can add the same activities twice, and Wealthfolio's sync
      can't merge them. {OTHER_TABS}
    </p>
  );
}
