// The account question (spec §8 step 2): an offered account (an empty one that passes the account
// checks, or one this client's statements were imported into before), or a new account named "PMS".

import { Button, Card, CardContent, CardDescription, CardHeader, CardTitle } from "@wealthfolio/ui";
import { useId, useState } from "react";
import type { AccountChoices, NotOfferedReason } from "../../host/index.ts";

const NOT_OFFERED: Record<NotOfferedReason, string> = {
  "not-empty": "it already has activities",
  "other-client": "another client's statements were imported into it",
  "unreadable-record": "this add-on's record for it can't be read",
  "account-rules": "it isn't an active INR securities account that tracks transactions with FIFO cost basis",
  "unreadable-account": "Wealthfolio returned it in a form this add-on can't use",
};

export function AccountPicker({
  choices, busy, createHeld = false, onChoose, onCreate,
}: {
  choices: AccountChoices;
  /** An answer is being saved: the buttons wait. */
  busy: boolean;
  /** A create whose reply was lost may still land: no other create until that's settled. */
  createHeld?: boolean;
  onChoose: (accountId: string) => void;
  onCreate: () => void;
}) {
  const name = useId();
  const [pick, setPick] = useState<string | undefined>(undefined);
  // A pick that's no longer offered (after a refresh) is no pick.
  const picked = choices.offered.some((c) => c.account.id === pick) ? pick : undefined;
  const setPicked = setPick;
  // Entries Wealthfolio returned that can't be read are counted with the accounts not offered.
  const unreadable = choices.unreadable ?? 0;
  const reasons = [...new Set([...choices.notOffered.map((n) => n.reason), ...(unreadable > 0 ? (["unreadable-account"] as const) : [])])];
  const notOffered = choices.notOffered.length + unreadable;
  return (
    <Card>
      <CardHeader>
        <CardTitle>Which Wealthfolio account should these statements go to?</CardTitle>
        <CardDescription>Asked once: the add-on remembers the account for these statements.</CardDescription>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        {choices.offered.length > 0 && (
          <fieldset className="flex flex-col gap-2">
            <legend className="sr-only">Accounts</legend>
            {choices.offered.map(({ account, kind }) => (
              <label key={account.id} className="flex items-center gap-2">
                <input type="radio" name={name} value={account.id} checked={picked === account.id} onChange={() => setPicked(account.id)} disabled={busy} />
                <span>{account.name}</span>
                <span className="text-muted-foreground text-sm">
                  {kind === "empty" ? "empty" : "these statements were imported into it before"}
                </span>
              </label>
            ))}
          </fieldset>
        )}
        {reasons.length > 0 && (
          <p className="text-muted-foreground text-sm">
            {notOffered === 1 ? "One account isn't offered" : `${notOffered} accounts aren't offered`}: {reasons.map((r) => NOT_OFFERED[r]).join("; ")}.
          </p>
        )}
        <div className="flex flex-wrap gap-2">
          {choices.offered.length > 0 && (
            <Button type="button" disabled={busy || picked === undefined} onClick={() => picked !== undefined && onChoose(picked)}>
              Use this account
            </Button>
          )}
          <Button type="button" variant={choices.offered.length > 0 ? "outline" : "default"} disabled={busy || createHeld} onClick={onCreate}>
            Create an account named PMS
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}
