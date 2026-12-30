import { Channel, invoke } from "@tauri-apps/api/core";

export type Progress = {
  phase: "checking" | "downloading" | "unpacking";
  part?: "connection" | "runtime";
  done?: number;
  total?: number;
};

export type Preparation =
  | Progress
  | { phase: "ready" }
  | { phase: "failed"; error: string };

// The native host alone resolves package locations from signed local pins.
export function prepareCore(
  userId: string,
  device: string,
  onProgress: (progress: Progress) => void,
) {
  const progress = new Channel<Progress>();
  progress.onmessage = onProgress;
  return invoke<void>("support_prepare", { userId, device, progress });
}

export function cancelPreparation(userId: string, device: string) {
  void invoke("support_prepare_cancel", { userId, device }).catch(() => {});
}
