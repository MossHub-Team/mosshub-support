import { invoke, isTauri } from "@tauri-apps/api/core";
import { useEffect, useRef, useState } from "react";
import { Check, LoaderCircle } from "lucide-react";
import type { Status, SupportClient } from "./support";

type Operation = "status" | "enable" | "disable";
const messages: Record<string, string> = {
  NOT_INSTALLED: "未找到 Codex CLI",
  CONFLICT: "同名插件来源不同，未覆盖",
  VERIFY: "插件校验未通过",
  STORAGE: "无法保存本地插件",
  PLATFORM: "请使用本机 Codex 配置",
  CODEX: "请检查 Codex CLI 及插件设置",
  PREVIEW: "请在客服客户端启用",
};

async function configure(mode: Operation) {
  if (!isTauri()) {
    if (mode === "status") return false;
    throw "PREVIEW";
  }
  return invoke<boolean>("support_codex_configure", { mode });
}

// Connection summaries contain only link metrics and the app's existing summary.
// Activity from the native plugin must be attributed to Codex on both screens.
function shareSummary(client: SupportClient, room: string, generation: number) {
  let closed = false;
  let last = client.assistance.read().summary;
  let ticket = 0;
  const submit = (sample: unknown) =>
    invoke<void>("support_codex_summary", { room, generation, sample }).catch(
      () => {},
    );
  const send = async () => {
    const seq = ++ticket;
    const quality = await client.linkQuality().catch(() => null);
    if (
      closed ||
      seq !== ticket ||
      client.connectionGeneration !== generation ||
      client.read().room !== room ||
      client.read().stage !== "online"
    )
      return;
    const link = quality
      ? {
          rtt: quality.rtt,
          bandwidth: quality.bandwidth,
          queued: quality.queued,
        }
      : null;
    await submit({ link, app: last ?? null });
  };
  const unsub = client.assistance.subscribe(() => {
    const summary = client.assistance.read().summary;
    if (last === summary) return;
    last = summary;
    void send();
  });
  void send();
  const timer = setInterval(() => void send(), 5000);
  const drain = async () => {
    while (!closed) {
      try {
        const call = await invoke<{
          id: string;
          name: string;
          arguments: Record<string, unknown>;
        } | null>("support_codex_next", { room, generation });
        if (
          !call ||
          typeof call.id !== "string" ||
          typeof call.name !== "string" ||
          !call.arguments ||
          typeof call.arguments !== "object" ||
          Array.isArray(call.arguments)
        ) {
          await new Promise((resolve) => setTimeout(resolve, 250));
          continue;
        }
        const result = await client.assistance.request(
          {
            op: "desktop",
            value: { kind: "call", name: call.name, arguments: call.arguments },
          },
          "agent",
        );
        if (!closed) {
          await invoke("support_codex_reply", {
            room,
            generation,
            id: call.id,
            result,
          });
        }
      } catch {
        if (!closed) await new Promise((resolve) => setTimeout(resolve, 500));
      }
    }
  };
  void drain();
  return () => {
    closed = true;
    clearInterval(timer);
    unsub();
    void submit(null);
  };
}

export function useNativeCodex(client: SupportClient, state: Status) {
  const { room, stage } = state;
  const active = client.staff && (stage === "idle" || stage === "online");
  const [enabled, setEnabled] = useState(false);
  const [busy, setBusy] = useState(() => active && isTauri());
  const [error, setError] = useState("");
  const request = useRef(0);
  const generation = client.connectionGeneration;
  async function apply(mode: Operation) {
    const id = ++request.current;
    setBusy(true);
    setError("");
    try {
      const result = await configure(mode);
      if (id !== request.current) return false;
      setEnabled(result === true);
      return result === true;
    } catch (err) {
      if (id !== request.current) return false;
      setEnabled(false);
      setError(messages[String(err)] ?? "无法确认 Codex 插件状态");
      return false;
    } finally {
      if (id === request.current) setBusy(false);
    }
  }
  useEffect(() => {
    setEnabled(false);
    setError("");
    if (active && isTauri()) void apply("status");
    else setBusy(false);
    return () => {
      request.current++;
    };
  }, [client, active]);
  useEffect(() => {
    if (!client.staff || !enabled || !room || !generation || stage !== "online")
      return;
    return shareSummary(client, room, generation);
  }, [client, enabled, room, generation, stage]);
  return { enabled, busy, error, apply };
}

export type CodexAccess = ReturnType<typeof useNativeCodex>;

export function NativeCodex({
  codex: { enabled, busy, error, apply },
  disabled,
}: {
  codex: CodexAccess;
  disabled: boolean;
}) {
  return (
    <div className="support-codex" role="group" aria-label="Codex">
      <span>Codex</span>
      <button
        type="button"
        aria-pressed={enabled}
        aria-busy={busy}
        className="mh-button mh-quiet"
        disabled={busy || disabled}
        title={
          enabled
            ? "已接入本机 Codex，点击停用"
            : "在本机 Codex 中启用支持状态及已授权的客户机工具"
        }
        onClick={() => void apply(enabled ? "disable" : "enable")}
      >
        {busy ? (
          <LoaderCircle size={13} aria-hidden="true" className="animate-spin" />
        ) : enabled ? (
          <Check size={13} aria-hidden="true" />
        ) : null}
        {enabled ? "已启用" : "启用"}
      </button>
      {error && <small role="alert">{error}</small>}
    </div>
  );
}
