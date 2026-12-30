import { useLayoutEffect, useRef } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { SupportClient } from "./support";
import {
  clientNames,
  type Summary,
  type ClientRow,
  type LocalApp,
  type Detail,
} from "./assistProtocol";

import type { ThemeChoice } from "./appearance";
type ClientSnapshot = { state: ClientRow["state"]; version?: string; available?: string; updateCheck?: ClientRow["check"] };
type ClientUpdate = { stage: string };
type InventoryResult = { data?: Record<string, ClientSnapshot>; isFetching: boolean; isError: boolean };
type Inventory = InventoryResult & { refetch(options: {cancelRefetch: false}): Promise<InventoryResult> };
export interface SupportHost {
  clients: readonly {id: string}[];
  detectClient(target: {id: string}): Promise<ClientSnapshot>;
  isClientUpdateBusy(task?: ClientUpdate): boolean;
  theme: ThemeChoice;
  setTheme(theme: ThemeChoice): void;
  soundEnabled(): boolean;
  setTaskSound(enabled: boolean): void;
}
export function summarize(data: Inventory["data"]) {
  const counts = { ready: 0, unavailable: 0, missing: 0, repair: 0 };
  for (const item of Object.values(data ?? {})) {
    if (Object.prototype.hasOwnProperty.call(counts, item.state))
      counts[item.state]++;
  }
  return counts;
}

// Bind to the same settings and discovery pipeline the customer uses.
// Desktop calls use the separately authorized native runtime.
function clientRow(
  id: ClientRow["id"],
  snapshot: ClientSnapshot | undefined,
  isClientUpdateBusy: SupportHost["isClientUpdateBusy"], task?: ClientUpdate,
): ClientRow {
  const version = (text?: string) =>
    text?.match(/^v?((?:\d{1,5}\.){1,3}\d{1,5})(?:[-+ ]|$)/)?.[1] ?? "-";
  const stage = task?.stage;
  return {
    id,
    state: snapshot?.state ?? "unavailable",
    version: version(snapshot?.version),
    available: version(snapshot?.available),
    check: snapshot?.updateCheck ?? "unknown",
    task: isClientUpdateBusy(task)
      ? "active"
      : stage === "failed" ||
          stage === "in_use" ||
          stage === "interrupted" ||
          stage === "needs_recheck"
        ? stage
        : "idle",
  };
}
export function useSupportTools(
  client: SupportClient,
  inventory: Inventory,
  version: string | undefined,
  enabled: boolean,
  tasks: Record<string, ClientUpdate | undefined>,
  navigate: LocalApp["navigate"], host: SupportHost,
) {
  const { theme, setTheme, clients, detectClient, soundEnabled, setTaskSound, isClientUpdateBusy } = host;
  const current = useRef(theme);
  const rows = useRef(inventory.data);
  const checking = useRef(inventory.isFetching);
  useLayoutEffect(() => {
    current.current = theme;
    rows.current = inventory.data;
    checking.current = inventory.isFetching;
  }, [theme, inventory.data, inventory.isFetching]);
  const refresh = inventory.refetch;
  useLayoutEffect(() => {
    if (!enabled) return;
    client.assistance.bindApp({
      saveDocument: client.saveDocument,
      desktop: client.desktop,
      closeDesktop: client.closeDesktop,
      inspect: (): Summary => ({
        version: version?.match(/^\d{1,5}\.\d{1,5}\.\d{1,5}/)?.[0] ?? "-",
        ...summarize(rows.current),
        checking: checking.current,
        theme: current.current,
        sound: soundEnabled(),
      }),
      async refresh() {
        const result = await refresh({ cancelRefetch: false });
        if (result.isError) throw new Error("inventory unavailable");
        rows.current = result.data;
        checking.current = result.isFetching;
      },
      setTheme(next) {
        setTheme(next);
        current.current = next;
      },
      setSound: setTaskSound,
      navigate,
      async query(action) {
        if (action.op === "link") return client.linkQuality();
        if (action.op === "health") {
          const health = await invoke<Omit<
            Extract<Detail, { kind: "health" }>,
            "kind"
          > | null>("mosshub_support_health");
          if (!health) throw new Error("health unavailable");
          return { ...health, kind: "health" };
        }
        if (action.op === "client") {
          const target = clients.find((c) => c.id === action.value);
          if (!target) throw new Error("unsupported client");
          const snapshot = await detectClient(target);
          return {
            kind: "clients",
            rows: [clientRow(action.value, snapshot, isClientUpdateBusy, tasks[action.value])],
          };
        }
        const ids = Object.keys(clientNames) as ClientRow["id"][];
        return {
          kind: "clients",
          rows: ids.map((id) => clientRow(id, rows.current?.[id], isClientUpdateBusy, tasks[id])),
        };
      },
    });
    return () => client.assistance.bindApp(undefined);
  }, [client, enabled, version, refresh, setTheme, tasks, navigate, host]);
}
