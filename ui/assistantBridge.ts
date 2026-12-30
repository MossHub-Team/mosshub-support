import type { DesktopTool } from "./desktopTools";
import { Channel, invoke } from "@tauri-apps/api/core";
import { validAction, type Action, type Result } from "./assistProtocol";

export type Runner = (input: {
  room: string;
  generation: number;
  task: string;
  documents?: boolean;
  desktopTools?: DesktopTool[];
  signal: AbortSignal;
  call(action: Action): Promise<Result>;
  prepare(): Promise<boolean>;
}) => Promise<string>;

export function downloadPackage(room: string, generation: number) {
  return invoke<void>("support_prepare_package", { room, generation });
}
export const runAssistant: Runner = async ({
  room,
  generation,
  task,
  documents = false,
  desktopTools = [],
  signal,
  call,
  prepare,
}) => {
  const run = crypto.randomUUID();
  const cancel = () => {
    void invoke("support_assistant_cancel", { run }).catch(() => {});
  };
  if (signal.aborted) return "";
  const onTool = new Channel<{
    seq: number;
    action: Action | { op: "staff_ssh" };
  }>();
  let expected = 1;
  let finished = false;
  onTool.onmessage = async ({ seq, action }) => {
    if (
      finished ||
      signal.aborted ||
      seq !== expected ||
      (action.op !== "staff_ssh" && !validAction(action))
    )
      return;
    expected++;
    const result =
      action.op === "staff_ssh" ? await prepare() : await call(action);
    if (!finished && !signal.aborted) {
      await invoke("support_assistant_reply", { run, seq, result }).catch(
        cancel,
      );
    }
  };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    return await invoke<string>("support_assistant_start", {
      room,
      generation,
      run,
      task,
      documents,
      desktopTools,
      onTool,
    });
  } catch (err) {
    switch (err) {
      case "PRIVATE":
        return "请输入 1 至 4000 字的任务。";
      case "SESSION":
        return "当前会话已变化，请确认连接。";
      case "UNAVAILABLE":
        return "此工作台尚未配置 Codex。下方工具可直接使用。";
      case "TIMEOUT":
        return "分析超时，请先查看操作记录。";
      case "STOPPED":
        return "分析已停止，请先查看操作记录。";
      default:
        return "未获得有效答复，请检查客服端 Codex 配置或手动协助。";
    }
  } finally {
    finished = true;
    signal.removeEventListener("abort", cancel);
  }
};
