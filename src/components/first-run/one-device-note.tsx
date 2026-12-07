// The one-device note (spec §7.2, §8 step 2): shown with the account question, once per client.

export const ONE_DEVICE_NOTE = "Import into this account from one device only.";

export function OneDeviceNote() {
  return (
    <p role="note" className="text-muted-foreground text-sm">
      {ONE_DEVICE_NOTE} Two devices importing into one account can add the same activities twice, and Wealthfolio's sync can't
      merge them.
    </p>
  );
}
