import { useEffect, useMemo, useRef, useState } from "react";
import { DEMO_CLIENT_ID } from "../shared/demoBooks";
import { ADDITIONAL_DEMO_CLIENT_IDS } from "../shared/demoCompanyBooks";
import { demoMonthEndInputs, type DemoLedger } from "../shared/demoMonthEnd";
import { buildChecklist, monthEndId, type MonthEndRecord } from "../shared/monthEnd";
import { periodKey, type Period } from "../shared/period";
import type { MonthEndItem } from "./data/demoData";
import type { ClientRequest, Transaction } from "./services/bookkeepingTypes";
import { toMonthEndItems, transactionFacts } from "./services/monthEndData";
import { monthEndService } from "./services/monthEndService";
import { reconciliationService, type RecordSummary } from "./services/reconciliationService";

export const ALL_DEMO_CLIENT_IDS = [DEMO_CLIENT_ID, ...ADDITIONAL_DEMO_CLIENT_IDS];

/** Under All clients (Demo Mode) every company's records are loaded; otherwise only the selected client's. */
export const loadedDemoClientIds = (selectedId: string | undefined, source: string) => (selectedId ? [selectedId] : source === "demo" ? ALL_DEMO_CLIENT_IDS : [DEMO_CLIENT_ID]);

export type ClientMonthEndContext = { id: string; name: string; ledger: DemoLedger; transactions: Transaction[]; requests: ClientRequest[] };
export type StoredMonthEnd = { records: RecordSummary[]; record: MonthEndRecord | null };

/** The month-end checks for one demo client, built from its stored reconciliations and sign-offs exactly as the Month End tab builds them. */
export function clientMonthEndItems(period: Period, context: ClientMonthEndContext, stored: StoredMonthEnd, today: string): MonthEndItem[] {
  const live = transactionFacts(period, context.transactions, context.requests);
  const inputs = demoMonthEndInputs(period, {
    records: stored.records, signoffs: stored.record?.signoffs ?? {}, closing: stored.record?.closing,
    liveTransactions: live.facts.total > 0 && live.undated === 0 ? live.facts : null, ledger: context.ledger, clientId: context.id, today,
  });
  return toMonthEndItems(buildChecklist(inputs));
}

type Args = { enabled: boolean; contexts: ClientMonthEndContext[]; period: Period; today: string; refreshToken: unknown };

/**
 * Month-end checks for the demo clients other than the selected one. Stored reconciliations and sign-offs are read from the server;
 * a client whose stored state could not be read has no entry, so the caller never treats it as complete.
 */
export function useClientsMonthEnd({ enabled, contexts, period, today, refreshToken }: Args) {
  const key = periodKey(period);
  const ids = contexts.map((context) => context.id).join(",");
  type Entry = { records: RecordSummary[] | null; record: MonthEndRecord | null | undefined };
  const scope = JSON.stringify([key, ids, refreshToken]);
  const [stored, setStored] = useState<{ scope: string; data: Record<string, Entry> }>();
  const latest = useRef(0);

  useEffect(() => {
    if (!enabled || !ids) return;
    const run = ++latest.current;
    Promise.all(ids.split(",").map(async (id): Promise<[string, Entry]> => {
      const [records, record] = await Promise.allSettled([reconciliationService.list("demo", id), monthEndService.get(monthEndId("demo", id, key))]);
      return [id, {
        records: records.status === "fulfilled" ? records.value.records : null,
        record: record.status === "fulfilled" ? record.value : undefined,
      }];
    })).then((entries) => {
      if (run === latest.current) setStored({ scope, data: Object.fromEntries(entries) });
    });
    return () => { latest.current += 1; };
  }, [enabled, ids, key, today, scope]);

  return useMemo(() => {
    const items: Record<string, MonthEndItem[]> = {};
    const reconciliations: Record<string, RecordSummary[] | null> = {};
    if (enabled && stored?.scope === scope) {
      for (const context of contexts) {
        const { records, record } = stored.data[context.id];
        reconciliations[context.id] = records;
        if (records && record !== undefined) items[context.id] = clientMonthEndItems(period, context, { records, record }, today);
      }
    }
    return { items, reconciliations };
  }, [enabled, contexts, stored, scope, period, today]);
}
