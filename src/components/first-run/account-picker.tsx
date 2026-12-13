// The account question (spec §8 step 2): an offered account (an empty one that passes the account
// checks, or one this client's statements were imported into before), or a new account.

import { Button, Card, CardContent, CardDescription, CardHeader, CardTitle, Input } from "@wealthfolio/ui";
import { useId, useState } from "react";
import { type AccountChoices, type NotOfferedReason, NEW_ACCOUNT } from "../../host/index.ts";
import { newAccountName } from "../../host/accounts.ts";
import { ACCOUNT_NAME_LENGTH, JUST_CREATED_ACCOUNT } from "./texts.ts";

const NOT_OFFERED: Record<NotOfferedReason, string> = {
  "not-empty": "it already has activities",
  "other-client": "another client's statements were imported into it",
  "unreadable-record": "this add-on's record for it can't be read",
  "account-rules": "it isn't an active INR securities account that tracks transactions with FIFO cost basis",
  "unreadable-account": "Wealthfolio returned it in a form this add-on can't use",
};

export function AccountPicker({
  choices, busy, createHeld = false, justCreatedId, onChoose, onCreate,
}: {
  choices: AccountChoices;
  /** An answer is being saved: the buttons wait. */
  busy: boolean;
  /** A create whose reply was lost may still land: no other create until that's settled. */
  createHeld?: boolean;
  /** The account returned by a confirmed create whose choice couldn't be saved. */
  justCreatedId?: string;
  onChoose: (accountId: string) => void;
  onCreate: (name: string) => void;
}) {
  const name = useId();
  const [pick, setPick] = useState<string | undefined>(undefined);
  const [newName, setNewName] = useState<string>(NEW_ACCOUNT.name);
  const trimmedName = newAccountName(newName);
  const invalidName = trimmedName === undefined;
  const nameHelp = `${name}-rename`;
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
                <span className="min-w-0 whitespace-pre-wrap break-words">{account.name}</span>
                <span className="text-muted-foreground text-sm">
                  {kind === "empty" ? "empty" : "these statements were imported into it before"}
                </span>
                {account.id === justCreatedId && <span className="text-sm font-medium">{JUST_CREATED_ACCOUNT}</span>}
              </label>
            ))}
          </fieldset>
        )}
        {reasons.length > 0 && (
          <p className="text-muted-foreground text-sm">
            {notOffered === 1 ? "One account isn't offered" : `${notOffered} accounts aren't offered`}: {reasons.map((r) => NOT_OFFERED[r]).join("; ")}.
          </p>
        )}
        {choices.offered.length > 0 && (
          <div>
            <Button type="button" disabled={busy || picked === undefined} onClick={() => picked !== undefined && onChoose(picked)}>
              Use this account
            </Button>
          </div>
        )}
        <div className="flex flex-col gap-2">
          <label className="flex flex-col gap-1">
            New account name
            <Input value={newName} onChange={(e) => setNewName(e.target.value)} disabled={busy || createHeld}
              aria-invalid={invalidName || undefined} aria-describedby={nameHelp} />
          </label>
          <p id={nameHelp} className={`text-sm ${invalidName ? "text-destructive" : "text-muted-foreground"}`}>{ACCOUNT_NAME_LENGTH} You can rename it later in Wealthfolio.</p>
          <div>
            <Button type="button" variant={choices.offered.length > 0 ? "outline" : "default"} disabled={busy || createHeld || invalidName}
              onClick={() => { if (trimmedName !== undefined) onCreate(trimmedName); }}>
              Create account
            </Button>
          </div>
        </div>
      </CardContent>
    </Card>
  );
}
