import { useId, useState, useSyncExternalStore } from "react";
import {
  Check,
  CircleAlert,
  Clock3,
  RotateCcw,
  ShieldCheck,
} from "lucide-react";
import type { Assistance } from "./assistance";
import {
  resultFailure,
  title,
  type Action,
  type Result,
} from "./assistProtocol";
import { documentFailures, type DocumentDetail } from "./sessionDocuments";

const quiet = "mh-button mh-quiet";
const undoLabel = "撤销外观或提示音更改";
const undoHint = "仅撤销上一次对 MossHub 外观或任务提示音的更改";
type Entry = ReturnType<Assistance["read"]>["history"][number];
const documentIssues: Partial<Record<DocumentDetail["status"], string>> =
  documentFailures;

function useAssistance(controller: Assistance) {
  return useSyncExternalStore(controller.subscribe, controller.read);
}

function operation(action: Action) {
  return action.op === "undo" ? undoLabel : title(action);
}

// Delivery, successful execution and a still-unknown outcome are distinct.
function feedback(result: Result) {
  if (!result.ok && result.error === "unknown")
    return { tone: "uncertain", message: "操作结果待核实" } as const;
  if (result.ok && "document" in result && result.document) {
    const { status } = result.document;
    if (status === "save_failed")
      return { tone: "uncertain", message: documentFailures[status] } as const;
    const message = documentIssues[status];
    if (message) return { tone: "error", message } as const;
  }
  const failure = resultFailure(result);
  if (!failure) return { tone: "success", message: "" } as const;
  return {
    tone: "error",
    message:
      result.ok || result.error === "failed" ? "本次操作未完成" : failure,
  } as const;
}

function actor(source: Entry["source"], customer = false) {
  if (source === "agent") return "Codex";
  if (source === "staff") return "客服";
  return customer ? "你" : "客户";
}

export function Activity({ controller }: { controller: Assistance }) {
  const { ready, history, pending, pendingSource, undoable } =
    useAssistance(controller);
  const last = history[0];
  if (!ready) return null;
  const status = !pending && last ? feedback(last.result) : null;
  const Icon =
    pending || status?.tone === "uncertain"
      ? Clock3
      : status?.tone === "error"
        ? CircleAlert
        : ShieldCheck;
  let text = "远程协助已连接，授权仅限本次支持";
  if (pending) {
    const who = pendingSource ? actor(pendingSource, true) : "";
    text = who + "正在" + operation(pending);
  } else if (last && status) {
    const who = actor(last.source, true);
    text = status.message
      ? who + " · " + status.message
      : who + "已" + operation(last.action);
  }
  return (
    <div
      className="assist-activity"
      data-tone={pending ? "pending" : status?.tone}
    >
      <Icon size={15} aria-hidden="true" />
      <span role="status" aria-atomic="true">
        {text}
      </span>
      {undoable && (
        <button
          type="button"
          className={quiet}
          title={undoHint}
          disabled={!!pending}
          onClick={() => void controller.undo()}
        >
          <RotateCcw size={13} aria-hidden="true" />
          {undoLabel}
        </button>
      )}
    </div>
  );
}

// Keep the existing receipt with its own history entry. Never mount the
// contents while collapsed or carry an expanded view to a different result.
function Receipt({ value }: { value: Record<string, unknown> }) {
  const id = useId();
  const [opened, setOpened] = useState<typeof value>();
  const expanded = opened === value;
  return (
    <div className="assist-receipt">
      <button
        type="button"
        aria-expanded={expanded}
        aria-controls={id}
        onClick={() => setOpened(expanded ? undefined : value)}
      >
        {expanded ? "收起结果" : "查看本次结果"}
      </button>
      <div id={id} hidden={!expanded}>
        {expanded && <pre tabIndex={0}>{JSON.stringify(value, null, 2)}</pre>}
      </div>
    </div>
  );
}

function HistoryItem({ entry, current }: { entry: Entry; current: boolean }) {
  const { action, result, source } = entry;
  const { tone, message } = feedback(result);
  const Icon =
    tone === "success" ? Check : tone === "uncertain" ? Clock3 : CircleAlert;
  return (
    <li data-tone={tone}>
      <Icon size={14} aria-hidden="true" />
      <span>
        {actor(source)} · {operation(action)}
      </span>
      {message && <small>{message}</small>}
      {current && result.ok && result.desktop && "result" in result.desktop && (
        <Receipt value={result.desktop.result} />
      )}
    </li>
  );
}

export function ActivityHistory({
  state,
}: {
  state: ReturnType<Assistance["read"]>;
}) {
  const { history, ready, pending, thinking } = state;
  if (!history.length) return null;
  // Reading the application summary must not displace the last operation's receipt.
  const latest = history.findIndex(({ action }) => action.op !== "inspect");
  return (
    <ul className="assist-history" aria-label="本次操作记录">
      {history.map((entry, i) => (
        <HistoryItem
          key={history.length - i}
          entry={entry}
          current={ready && !pending && !thinking && i === latest}
        />
      ))}
    </ul>
  );
}
