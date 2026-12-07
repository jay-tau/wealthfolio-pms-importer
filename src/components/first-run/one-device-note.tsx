// The one-device note (spec §7.2, §8 step 2): shown with the account question, once per client. It
// says what holds: nothing coordinates two devices; tabs on one device are kept apart by the locks
// and the record re-read before every record write, which on Wealthfolio 3.13.1 (whose add-on
// iframe can't use Web Locks) leaves one call's window, so it says "stops", not "safe".

export const ONE_DEVICE_NOTE = "Import into this account from one device only.";
export const OTHER_TABS = "On this device, an import that finds another tab changed the account stops instead of overwriting it.";

export function OneDeviceNote() {
  return (
    <p role="note" className="text-muted-foreground text-sm">
      {ONE_DEVICE_NOTE} Two devices importing into one account at once can add the same activities twice, and Wealthfolio's sync
      can't merge them. {OTHER_TABS}
    </p>
  );
}
