import { useEffect, useSyncExternalStore } from "react";
import { Headphones, PhoneOff } from "lucide-react";
import type { SupportClient } from "./support";

import "./endSupport.css";

function canEnd(client: SupportClient) {
  const { stage, room } = client.read();
  return !!room && ["connecting", "online", "reconnecting"].includes(stage);
}

export function EndSupport({ client }: { client: SupportClient }) {
  return (
    <button
      type="button"
      className="mh-button stop-link"
      aria-label="结束支持"
      aria-keyshortcuts="Control+F10"
      title="结束支持 (Ctrl+F10)"
      onClick={() => client.end()}
    >
      <PhoneOff size={15} aria-hidden="true" />
      结束支持
      <kbd aria-hidden="true">Ctrl+F10</kbd>
    </button>
  );
}

export function SupportEntry({
  client,
  active,
  busy,
  show,
}: {
  client: SupportClient;
  active: boolean;
  busy: boolean;
  show: () => void;
}) {
  const state = useSyncExternalStore(client.subscribe, client.read);
  const incoming = state.stage === "invited" && !client.staff;
  const joined = canEnd(client);
  // The footer stays mounted while switching pages. Capture before media dialogs.
  useEffect(() => {
    if (!joined) return;
    function shortcut(event: KeyboardEvent) {
      if (
        event.key !== "F10" ||
        !event.ctrlKey ||
        event.shiftKey ||
        event.altKey ||
        event.metaKey ||
        event.isComposing ||
        event.repeat ||
        !canEnd(client)
      )
        return;
      event.preventDefault();
      event.stopPropagation();
      client.end();
    }
    window.addEventListener("keydown", shortcut, true);
    return () => window.removeEventListener("keydown", shortcut, true);
  }, [client, joined]);
  if (client.staff && !joined && !state.room) return null;
  const status =
    state.stage === "reconnecting"
      ? "正在恢复连接"
      : state.stage === "connecting"
        ? "连接中"
        : state.stage === "online"
          ? "支持中"
          : incoming
            ? "客服邀请"
            : client.staff
              ? "等待客户接受"
              : "技术支持";
  return (
    <>
      {!active && incoming && (
        <div className="mh-card support-invite" role="status">
          <Headphones size={17} />
          收到客服支持邀请
          <button
            className="mh-button mh-primary"
            disabled={busy}
            onClick={show}
          >
            查看
          </button>
        </div>
      )}
      {(!client.staff || !active) && (
        <button
          type="button"
          className="mh-button mh-quiet support-entry"
          disabled={busy}
          aria-current={active ? "page" : undefined}
          onClick={show}
          title={client.staff ? "客服工作台" : "技术支持"}
        >
          <Headphones size={14} />
          {status}
          {state.unread > 0 && <span>({state.unread})</span>}
        </button>
      )}
      {!active && joined && <EndSupport client={client} />}
    </>
  );
}
