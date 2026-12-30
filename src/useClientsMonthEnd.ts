import { useEffect, useMemo, useRef, useState } from "react";
import { DEMO_CLIENT_ID } from "../shared/demoBooks";
import { ADDITIONAL_DEMO_CLIENT_IDS } from "../shared/demoCompanyBooks";
import { demoMonthEndInputs, type DemoLedger } from "../shared/demoMonthEnd";
import { buildChecklist, completionPercent, monthEndId, type Checklist, type MonthEndRecord } from "../shared/monthEnd";
import { periodKey, type Period } from "../shared/period";
import type { MonthEndItem } from "./data/demoData";
import type { ClientRequest, Transaction } from "./services/bookkeepingTypes";
import { toMonthEndItems, transactionFacts } from "./services/monthEndData";
import { monthEndService } from "./services/monthEndService";
import { reconciliationService, type RecordSummary } from "./services/reconciliationService";

export const ALL_DEMO_CLIENT_IDS = [DEMO_CLIENT_ID, ...ADDITIONAL_DEMO_CLIENT_IDS];

/** Under All clients (Demo Mode) every company's records are loaded; otherwise only the selected client's. */
export const loadedDemoClientIds = (selectedId: string | undefined, source: string) => (selectedId ? [selectedId] : source === "demo" ? ALL_DEMO_CLIENT_IDS : [DEMO_CLIENT_ID]);

export type ClientMonthEndContext = { id: string; name: string; ledger: DemoLedger; transactions: Transaction[]; requests: ClientRequest[]; available?: boolean };
export type StoredMonthEnd = { records: RecordSummary[]; record: MonthEndRecord | null };
export type ClientMonthEndSummary = { items: MonthEndItem[] | null; percent: number | null; reconciliations: RecordSummary[] | null; error: boolean };

/** Build the same checklist used by the selected client's Month End tab. */
export function clientMonthEndChecklist(period: Period, context: ClientMonthEndContext, stored: StoredMonthEnd, today: string): Checklist {
  const live = transactionFacts(period, context.transactions, context.requests);
  const inputs = demoMonthEndInputs(period, {
    records: stored.records, signoffs: stored.record?.signoffs ?? {}, closing: stored.record?.closing,
    liveTransactions: live.facts.total > 0 && live.undated === 0 ? live.facts : null, ledger: context.ledger, clientId: context.id, today,
  });
  return buildChecklist(inputs);
}

export function clientMonthEndItems(period: Period, context: ClientMonthEndContext, stored: StoredMonthEnd, today: string): MonthEndItem[] {
  return toMonthEndItems(clientMonthEndChecklist(period, context, stored, today));
}

type Args = { enabled: boolean; contexts: ClientMonthEndContext[]; period: Period; today: string; refreshToken: unknown };
type LoadedClient = { records: RecordSummary[] | null; record: MonthEndRecord | null | undefined };

/**
 * Reads saved reconciliations and sign-offs for demo client summaries.
 * Incomplete source data is shown as unavailable rather than replaced with a demo summary.
 */
export function useClientsMonthEnd({ enabled, contexts, period, today, refreshToken }: Args): Record<string, ClientMonthEndSummary> {
  const key = periodKey(period);
  const ids = contexts.map((context) => context.id).join(",");
  const snapshot = useMemo(() => ({}), [enabled, ids, key, refreshToken]);
  const [stored, setStored] = useState<{ snapshot: object | null; data: Record<string, LoadedClient> }>({ snapshot: null, data: {} });
  const latest = useRef(0);

  useEffect(() => {
    if (!enabled || !ids) return;
    const run = ++latest.current;
    Promise.all(ids.split(",").map(async (id): Promise<[string, LoadedClient]> => {
      const [records, record] = await Promise.allSettled([reconciliationService.list("demo", id), monthEndService.get(monthEndId("demo", id, key))]);
      return [id, { records: records.status === "fulfilled" ? records.value.records : null, record: record.status === "fulfilled" ? record.value : undefined }];
    })).then((entries) => {
      if (run !== latest.current) return;
      setStored({ snapshot, data: Object.fromEntries(entries) });
    });
    return () => { latest.current += 1; };
  }, [enabled, ids, key, snapshot]);

  return useMemo(() => {
    const result: Record<string, ClientMonthEndSummary> = {};
    if (!enabled || stored.snapshot !== snapshot) return result;
    for (const context of contexts) {
      const saved = stored.data[context.id];
      if (!saved) continue;
      const checklist = context.available !== false && saved.records && saved.record !== undefined
        ? clientMonthEndChecklist(period, context, { records: saved.records, record: saved.record }, today)
        : null;
      result[context.id] = {
        items: checklist ? toMonthEndItems(checklist) : null,
        percent: checklist ? completionPercent(checklist) : null,
        reconciliations: saved.records,
        error: saved.records === null || saved.record === undefined,
      };
    }
    return result;
  }, [contexts, enabled, stored, snapshot, period, today]);
}
