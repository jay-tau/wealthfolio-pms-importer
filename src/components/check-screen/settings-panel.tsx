// The settings panel (spec §7.3, §5): the accounts this add-on keeps a saved history for, each with
// "Release the unfinished import" (spec §7.2's release of a batch that provably wrote nothing) and
// "Forget this account" behind a confirmation. Accounts are named as Wealthfolio names them; what the
// panel says of each is fixed text. Every outcome is read back by reading the panel again.

import { Button } from "@wealthfolio/ui";
import { useCallback, useEffect, useRef, useState } from "react";
import { type HostAccount, type HostDeps, HostError, forgetAccount, readAccounts, readRecord, releaseBatch, validAccountId } from "../../host/index.ts";
import { TEXT } from "./texts.ts";
import { forgetText, releaseText } from "./view.ts";

interface Row {
  account: HostAccount;
  /** The record's state, as the panel words it. */
  state: "history" | "unfinished" | "forgetting" | "unreadable";
  /** An open batch never handed to `import`: one release may clear. */
  releasable: boolean;
}

/** A fixed text: a host error's own, or a fixed sentence (never a thrown value's text). */
const errorText = (e: unknown) => (e instanceof HostError ? e.message : "Wealthfolio couldn't be reached. Try again.");

/** The accounts Wealthfolio lists that have a record of this add-on, read afresh. */
async function readRows(deps: HostDeps): Promise<Row[]> {
  const { accounts } = await readAccounts(deps.host);
  const rows: Row[] = [];
  for (const account of accounts) {
    if (!validAccountId(account.id)) continue;
    const r = await readRecord(deps.host, account.id, deps);
    if (r.kind === "none") continue;
    if (r.kind === "unreadable") rows.push({ account, state: "unreadable", releasable: false });
    else {
      const batch = r.record.batch;
      const state = r.record.forgetting ? "forgetting" : batch ? "unfinished" : "history";
      rows.push({ account, state, releasable: batch !== undefined && batch.submittedAt === undefined && !r.record.forgetting });
    }
  }
  return rows;
}

export function SettingsPanel({ deps, disabled, refresh, onChanged }: {
  deps: HostDeps;
  /** An import is running: nothing here can be pressed. */
  disabled: boolean;
  /** Bumped by the page when what's stored may have changed (an import ran): the panel reads again. */
  refresh: number;
  /** Something here changed what's stored (a release or a Forget): the page checks its drop again. */
  onChanged: () => void;
}) {
  const [rows, setRows] = useState<Row[] | undefined>(undefined);
  const [problem, setProblem] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [confirming, setConfirming] = useState<string | undefined>(undefined);
  const [outcome, setOutcome] = useState<{ account: string; text: string } | undefined>(undefined);
  const latest = useRef(0);

  const read = useCallback(async () => {
    const mine = ++latest.current;
    try {
      const fresh = await readRows(deps);
      if (latest.current !== mine) return;
      setRows(fresh);
      setProblem(undefined);
    } catch (e) {
      if (latest.current === mine) setProblem(errorText(e));
    }
  }, [deps]);

  useEffect(() => {
    void read();
  }, [read, refresh]);

  const act = async (accountId: string, run: () => Promise<string>) => {
    if (busy) return;
    setBusy(true);
    setConfirming(undefined);
    try {
      setOutcome({ account: accountId, text: await run() });
    } catch (e) {
      setOutcome({ account: accountId, text: errorText(e) });
    } finally {
      setBusy(false);
      await read();
      onChanged();
    }
  };

  const off = disabled || busy;
  return (
    <section aria-label={TEXT.settingsTitle} aria-busy={busy} className="flex flex-col gap-3 border-t pt-4">
      <h2 className="font-medium">{TEXT.settingsTitle}</h2>
      <p className="text-sm text-muted-foreground">{TEXT.settingsIntro}</p>
      {problem && (
        <p role="alert" className="text-destructive text-sm">
          {problem}{" "}
          <button type="button" className="underline" onClick={() => void read()}>{TEXT.readAgain}</button>
        </p>
      )}
      {rows && rows.length === 0 && <p className="text-sm">{TEXT.noAccounts}</p>}
      <ul className="flex flex-col gap-3">
        {(rows ?? []).map(({ account, state, releasable }) => (
          <li key={account.id} data-account={account.id} className="flex flex-col gap-2">
            <span>
              {account.name}
              {state !== "history" && <span className="text-muted-foreground text-sm"> ({state === "unfinished" ? TEXT.unfinished : state === "forgetting" ? TEXT.forgetting : TEXT.unreadableRecord})</span>}
            </span>
            <div className="flex flex-wrap gap-2">
              {releasable && (
                <Button type="button" variant="outline" disabled={off} onClick={() => void act(account.id, async () => releaseText(await releaseBatch(deps, account.id)))}>
                  {TEXT.release}
                </Button>
              )}
              <Button type="button" variant="outline" disabled={off} onClick={() => setConfirming(account.id)}>
                {TEXT.forget}
              </Button>
            </div>
            {confirming === account.id && (
              <div role="alertdialog" aria-label={TEXT.forgetConfirmTitle} className="flex flex-col gap-2 rounded border p-3">
                <p className="font-medium">{TEXT.forgetConfirmTitle}</p>
                <p className="text-sm">{TEXT.forgetConfirm}</p>
                <div className="flex gap-2">
                  <Button type="button" variant="destructive" disabled={off} onClick={() => void act(account.id, async () => forgetText(await forgetAccount(deps, account.id)))}>
                    {TEXT.forgetYes}
                  </Button>
                  <Button type="button" variant="outline" onClick={() => setConfirming(undefined)}>
                    {TEXT.forgetNo}
                  </Button>
                </div>
              </div>
            )}
            {outcome?.account === account.id && <p role="status" className="text-sm">{outcome.text}</p>}
          </li>
        ))}
      </ul>
      {/* An outcome for an account the panel no longer lists (forgotten): still said. */}
      {outcome && !(rows ?? []).some((r) => r.account.id === outcome.account) && <p role="status" className="text-sm">{outcome.text}</p>}
    </section>
  );
}
