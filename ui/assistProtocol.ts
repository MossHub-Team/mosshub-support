import {
  validDesktopAction,
  validDesktopResult,
  type DesktopAction,
  type DesktopResult,
} from "./desktopTools";
import { isThemeChoice, type ThemeChoice } from "./appearance";
import {
  SessionDocuments,
  validDocument,
  validDocDetail,
  documentTitles,
  type DocumentAction,
  type DocumentDetail,
  type SaveDocument,
} from "./sessionDocuments";

// Application diagnostics use structured summaries. Desktop tools carry their
// upstream payloads after the customer accepts the desktop agreement.
export const protocol = "mosshub-assist/1";
export const agreement = "support-documents/1";
export const tools = [
  "inspect",
  "refresh",
  "theme",
  "sound",
  "undo",
  "clients",
  "client",
  "health",
  "link",
  "navigate",
] as const;
export const clientNames = {
  "codex-cli": "Codex CLI",
  "codex-desktop": "Codex Desktop",
  "claude-cli": "Claude Code",
  "claude-desktop": "Claude Desktop",
  opencode: "OpenCode",
  dsh: "DeepSeek Harness",
  workbuddy: "WorkBuddy",
};
export const pages = {
  clients: "客户端",
  settings: "设置",
  support: "技术支持",
} as const;
export const engines = {
  pwsh7: "PowerShell 7",
  pwsh6: "PowerShell 6",
  windows: "Windows PowerShell",
  cmd: "CMD",
  native: "原生检查",
};
export type ClientId = keyof typeof clientNames;
export type ClientRow = {
  id: ClientId;
  state: "ready" | "missing" | "repair" | "unavailable";
  version: string;
  available: string;
  check: "pending" | "failed" | "complete" | "unknown";
  task:
    | "idle"
    | "active"
    | "failed"
    | "interrupted"
    | "in_use"
    | "needs_recheck";
};
export type Detail =
  | { kind: "clients"; rows: ClientRow[] }
  | {
      kind: "health";
      engine: keyof typeof engines;
      release: boolean;
      account: boolean;
      deployment: boolean;
      mcp: boolean;
    }
  | { kind: "link"; rtt: number; bandwidth: number; queued: number };
type Query =
  | { op: "clients" | "health" | "link" }
  | { op: "client"; value: ClientId };
export type Action =
  | DesktopAction
  | DocumentAction
  | { op: "inspect" | "refresh" | "undo" }
  | Query
  | { op: "navigate"; value: keyof typeof pages }
  | { op: "theme"; value: ThemeChoice }
  | { op: "sound"; value: boolean };
export type Summary = {
  version: string;
  ready: number;
  missing: number;
  repair: number;
  unavailable: number;
  checking: boolean;
  theme: ThemeChoice;
  sound: boolean;
};
export type LocalApp = {
  desktop?: (
    value: DesktopAction["value"],
  ) => Promise<DesktopResult["desktop"]>;
  closeDesktop?: () => void;
  saveDocument?: SaveDocument;
  inspect(): Summary;
  query(action: Query): Promise<Detail>;
  navigate(page: keyof typeof pages): boolean;
  refresh(): Promise<void>;
  setTheme(value: ThemeChoice): void;
  setSound(value: boolean): void;
};
export const errors = [
  "denied",
  "busy",
  "failed",
  "unknown",
  "changed",
  "limit",
] as const;
export type Failure = (typeof errors)[number];
export type Result =
  | DesktopResult
  | {
      ok: true;
      document: DocumentDetail;
      desktop?: never;
      data?: never;
      undoable?: never;
      detail?: never;
    }
  | {
      ok: true;
      data: Summary;
      desktop?: never;
      undoable: boolean;
      detail?: Detail;
    }
  | { ok: false; error: Failure };
export type Source = "agent" | "staff" | "customer";
export const themes: Record<ThemeChoice, string> = {
  light: "浅色",
  dark: "深色",
  linen: "米白 · 哑金",
  system: "跟随系统",
};
export function title(action: Action) {
  switch (action.op) {
    case "desktop":
      return action.value.kind === "list"
        ? "读取客户机工具清单"
        : "执行客户机工具 " + action.value.name;
    case "document":
      return documentTitles[action.value.kind];
    case "inspect":
      return "查看应用状态";
    case "refresh":
      return "重新检测客户端";
    case "sound":
      return action.value ? "开启任务提示音" : "关闭任务提示音";
    case "theme":
      return "切换外观为" + themes[action.value];
    case "undo":
      return "撤销上次调整";
    case "clients":
      return "查看客户端版本及更新状态";
    case "client":
      return "检测 " + clientNames[action.value];
    case "health":
      return "检查 MossHub 组件";
    case "link":
      return "检查直连质量";
    case "navigate":
      return "打开" + pages[action.value] + "页";
  }
}
export const failures: Record<Failure, string> = {
  denied: "当前无法确认授权，未执行",
  busy: "正在处理另一项操作",
  failed: "未能完成，请重新查看状态",
  changed: "设置已有变化，已保留当前选择",
  unknown: "结果待核实，请查看状态",
  limit: "本次协助已达到操作上限",
};
export function resultFailure(result: Result): string | undefined {
  if (!result.ok) return failures[result.error];
  if (
    result.desktop &&
    "result" in result.desktop &&
    result.desktop.result.isError === true
  )
    return "客户机工具返回错误，请查看回执";
  return undefined;
}
export function exact(
  value: unknown,
  keys: string[],
): value is Record<string, unknown> {
  return (
    !!value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((key) => Object.prototype.hasOwnProperty.call(value, key))
  );
}
export function validAction(value: unknown): value is Action {
  if (exact(value, ["op", "value"]) && value.op === "desktop")
    return validDesktopAction(value.value);
  if (exact(value, ["op", "value"]) && value.op === "document")
    return validDocument(value.value);
  if (exact(value, ["op"]))
    return ["inspect", "refresh", "undo", "clients", "health", "link"].some(
      (op) => op === value.op,
    );
  return (
    exact(value, ["op", "value"]) &&
    ((value.op === "theme" && isThemeChoice(value.value)) ||
      (value.op === "client" &&
        typeof value.value === "string" &&
        Object.keys(clientNames).includes(value.value)) ||
      (value.op === "navigate" &&
        typeof value.value === "string" &&
        Object.keys(pages).includes(value.value)) ||
      (value.op === "sound" && typeof value.value === "boolean"))
  );
}
function validDetail(d: unknown): d is Detail {
  if (exact(d, ["kind", "rtt", "bandwidth", "queued"]))
    return (
      d.kind === "link" &&
      [d.rtt, d.bandwidth, d.queued].every(
        (n) =>
          typeof n === "number" &&
          Number.isInteger(n) &&
          n >= -1 &&
          n <= 2147483647,
      )
    );
  if (exact(d, ["kind", "engine", "release", "account", "deployment", "mcp"]))
    return (
      d.kind === "health" &&
      Object.keys(engines).some((engine) => d.engine === engine) &&
      [d.release, d.account, d.deployment, d.mcp].every(
        (v) => typeof v === "boolean",
      )
    );
  const numeric = (v: unknown) =>
    typeof v === "string" && /^(?:\d{1,5}\.){1,3}\d{1,5}$|^-$/.test(v);
  return (
    exact(d, ["kind", "rows"]) &&
    d.kind === "clients" &&
    Array.isArray(d.rows) &&
    d.rows.length > 0 &&
    d.rows.length <= 7 &&
    d.rows.every(
      (row) =>
        exact(row, ["id", "state", "version", "available", "check", "task"]) &&
        Object.keys(clientNames).some((id) => id === row.id) &&
        numeric(row.version) &&
        numeric(row.available) &&
        ["ready", "missing", "repair", "unavailable"].some(
          (v) => v === row.state,
        ) &&
        ["pending", "failed", "complete", "unknown"].some(
          (v) => v === row.check,
        ) &&
        [
          "idle",
          "active",
          "failed",
          "interrupted",
          "in_use",
          "needs_recheck",
        ].some((v) => v === row.task),
    )
  );
}
export function validSummary(value: unknown): value is Summary {
  return (
    exact(value, [
      "version",
      "ready",
      "missing",
      "repair",
      "unavailable",
      "checking",
      "theme",
      "sound",
    ]) &&
    typeof value.version === "string" &&
    /^(?:\d{1,5}\.){2}\d{1,5}$|^-$/.test(value.version) &&
    [value.ready, value.missing, value.repair, value.unavailable].every(
      (n) => typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= 100,
    ) &&
    typeof value.checking === "boolean" &&
    isThemeChoice(value.theme) &&
    typeof value.sound === "boolean"
  );
}
export function validResult(value: unknown): value is Result {
  if (exact(value, ["ok", "desktop"]))
    return value.ok === true && validDesktopResult(value.desktop);
  if (exact(value, ["ok", "document"]))
    return value.ok === true && validDocDetail(value.document);
  if (exact(value, ["ok", "error"]))
    return value.ok === false && errors.includes(value.error as Failure);
  return (
    (exact(value, ["ok", "data", "undoable"]) ||
      (exact(value, ["ok", "data", "undoable", "detail"]) &&
        validDetail(value.detail))) &&
    value.ok === true &&
    validSummary(value.data) &&
    typeof value.undoable === "boolean"
  );
}
export const failure = (error: Failure): Result => ({ ok: false, error });
type Change = Extract<Action, { op: "theme" | "sound" }>;
export class AppTools {
  private readonly documents = new SessionDocuments();
  private undo?: { before: Change; after: Change };
  constructor(private readonly app: () => LocalApp | undefined) {}
  clear() {
    this.undo = undefined;
    this.documents.clear();
  }
  private matches(state: Summary) {
    return !!this.undo && state[this.undo.after.op] === this.undo.after.value;
  }
  async run(action: Action, active: () => boolean): Promise<Result> {
    const app = this.app();
    if (!app || !active() || !validAction(action)) return failure("denied");
    try {
      if (action.op === "desktop") {
        if (!app.desktop) return failure("denied");
        const desktop = await app.desktop(action.value);
        return validDesktopResult(desktop)
          ? { ok: true, desktop }
          : failure("failed");
      }
      if (action.op === "document") {
        if (!app.saveDocument) return failure("denied");
        const document = await this.documents.run(
          action.value,
          app.saveDocument,
          active,
        );
        return active() && validDocDetail(document)
          ? { ok: true, document }
          : failure("unknown");
      }
      const state = app.inspect();
      if (!validSummary(state)) return failure("failed");
      let detail: Detail | undefined;
      const apply = (change: Change) =>
        change.op === "theme"
          ? app.setTheme(change.value)
          : app.setSound(change.value);
      if (
        action.op === "client" ||
        action.op === "clients" ||
        action.op === "health" ||
        action.op === "link"
      ) {
        detail = await app.query(action);
        if (!validDetail(detail)) return failure("failed");
      } else if (action.op === "navigate") {
        if (!app.navigate(action.value)) return failure("busy");
      } else if (action.op === "refresh") {
        await app.refresh();
      } else if (action.op === "undo") {
        if (!this.undo || !this.matches(state)) {
          this.clear();
          return failure("changed");
        }
        apply(this.undo.before);
        this.clear();
      } else if (action.op === "theme" || action.op === "sound") {
        if (state[action.op] !== action.value) {
          const before: Change =
            action.op === "theme"
              ? { op: "theme", value: state.theme }
              : { op: "sound", value: state.sound };
          apply(action);
          this.undo = { before, after: action };
        }
      }
      if (!active()) return failure("unknown");
      const data = this.app()?.inspect();
      if (!validSummary(data)) return failure("failed");
      return {
        ok: true,
        data,
        undoable: this.matches(data),
        ...(detail ? { detail } : {}),
      };
    } catch (error) {
      return failure(error === "unknown" ? "unknown" : "failed");
    }
  }
}
