import { Blob as NodeBlob, File as NodeFile } from "node:buffer";
import { webcrypto } from "node:crypto";
import { act, cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SupportPage } from "./SupportPage";
import { SupportClient, type Command } from "./support";
import { desktopAgreement } from "./desktopTools";
import type { NetReply, NetRequest } from "./mossnet";
import { chunk } from "./wire";

const invoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke, isTauri: () => true, Channel: class {} }));
vi.mock("./preparation", () => ({
  prepareCore: vi.fn(async () => {}),
  cancelPreparation: vi.fn(),
}));

const room = "43e69955-b124-4e9b-9d97-21bc4b51d739";
const rtc = vi.fn(() => { throw Error("unexpected SDP"); });
const clients: SupportClient[] = [];
function client(staff: boolean) {
  const c = new SupportClient(staff ? "staff" : "member", staff);
  clients.push(c);
  c.start();
  return c;
}
beforeEach(() => {
  vi.stubGlobal("RTCPeerConnection", rtc);
  vi.stubGlobal("crypto", webcrypto);
  vi.stubGlobal("Blob", NodeBlob);
  vi.stubGlobal("File", NodeFile);
  localStorage.clear();
});
afterEach(() => {
  cleanup();
  for (const c of clients.splice(0)) c.dispose();
  localStorage.clear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.clearAllMocks();
});

type Frame = NonNullable<NetReply["frames"]>[number];
type Request = NetRequest & { staff: boolean; device: string };
const open: NetReply = { ok: true, state: "open", rttMs: 17, upKbps: 1024, buffered: 0 };
const closed: NetReply = { ok: false, state: "closed", code: "disconnected" };
function endpoint() {
  return {
    inbox: [] as Frame[],
    wake: undefined as ((r: NetReply) => void) | undefined,
    id: "",
    deliver(reply: NetReply) {
      const wake = this.wake;
      this.wake = undefined;
      wake?.(reply);
    },
  };
}

// Only the two Tauri boundaries are simulated. Both clients use the real
// conversation, consent, attachment and Codex handlers. No desktop is opened.
function bridge() {
  const left = endpoint(), right = endpoint();
  const calls: Request[] = [];
  const signals: Command[] = [];
  const frames: Frame[] = [];
  const state = {
    accepted: false, mossnet: true, generation: 1, away: false, deny: false,
    busy: false, holdFile: false, fileBlocks: 0,
  };
  const tool = vi.fn(async () => ({
    result: { content: [{ type: "text", text: "样本".repeat(14000) }] },
  }));
  let offerTool: ((value: unknown) => void) | undefined;
  invoke.mockImplementation(async (method, args) => {
    if (method === "support_codex_configure") return true;
    if (method === "support_codex_next")
      return new Promise(resolve => { offerTool = resolve; });
    if (method === "support_desktop") return tool();
    if (method === "mosshub_support") {
      const q = args.request as Command;
      signals.push(q);
      if (q.action === "end") return { state: "closed" };
      if (q.action === "logs") return { rows: [{ title: "支持", result: "成功" }] };
      if (q.action === "accept") state.accepted = true;
      return {
        room, generation: state.generation, supportVersion: 1, peerAway: state.away,
        state: state.accepted ? "accepted" : "invited",
        mossnet: state.accepted && state.mossnet || undefined,
      };
    }
    if (method !== "mosshub_support_net") return;
    const q = args.request as Request;
    calls.push(q);
    const [me, peer] = q.staff ? [right, left] : [left, right];
    if (q.action === "start") {
      if (state.deny) return { ...closed, code: "denied" };
      me.id = q.id;
      return { ok: true, state: "connecting" };
    }
    if (q.id !== me.id) return closed;
    if (q.action === "close") {
      me.deliver(closed);
      me.id = "";
      me.inbox = [];
      return closed;
    }
    if (q.action === "poll") {
      if (me.inbox.length) return { ...open, frames: me.inbox.splice(0) };
      if (calls.filter(c => c.id === q.id && c.action === "poll").length === 1) return open;
      return new Promise<NetReply>(resolve => { me.wake = resolve; });
    }
    if (q.action === "send") {
      if (state.busy) {
        state.busy = false;
        return { ok: false, state: "open", code: "busy" };
      }
      frames.push(...q.frames);
      for (const frame of q.frames) {
        if (state.holdFile && frame.channel === "file" && ++state.fileBlocks > 1) continue;
        peer.inbox.push(frame);
      }
      if (peer.wake && peer.inbox.length) peer.deliver({ ...open, frames: peer.inbox.splice(0) });
      return open;
    }
    throw Error("unexpected method");
  });
  return { left, right, state, calls, signals, frames, tool, codex: () =>
    offerTool?.({ id: "isolated", name: "fixture_info", arguments: {} }) };
}

it("普通端与客服原页面同意后才开三路，聊天、签收、日志和 Codex 分片工具均经原流程", async () => {
  const host = bridge();
  const staff = client(true), customer = client(false);
  customer.assistance.bindApp({
    desktop: customer.desktop, saveDocument: customer.saveDocument,
    inspect: () => ({ version: "0.1.1", theme: "linen", sound: false,
      ready: 1, missing: 0, repair: 0, unavailable: 0, checking: false }),
    refresh: vi.fn(), query: vi.fn(), setSound: vi.fn(), setTheme: vi.fn(), navigate: vi.fn(),
  });
  await customer.prepare();
  const operator = within(render(
    <SupportPage client={staff} profile="客服" open={vi.fn()} />,
  ).container);
  const member = within(render(
    <SupportPage client={customer} profile="用户" open={vi.fn()} />,
  ).container);
  fireEvent.change(operator.getByLabelText("客户邮箱"), { target: { value: "test@example.invalid" } });
  const invite = operator.getByRole("button", { name: "发起远程支持" });
  await waitFor(() => expect(invite).toBeEnabled());
  fireEvent.click(invite);
  await waitFor(() => expect(staff.read().stage).toBe("invited"));
  await act(async () => { await customer.run("poll"); });
  expect(host.calls).toHaveLength(0);
  fireEvent.click(member.getByRole("button", { name: "同意并连接" }));
  await waitFor(() => expect(customer.read().stage).toBe("online"));
  await act(async () => { await staff.run("poll"); });
  await waitFor(() => expect(staff.assistance.read().desktop).toBe(true));
  expect(staff.assistance.read().documents).toBe(true);
  expect(host.calls.filter(q => q.action === "start")).toHaveLength(2);
  expect(rtc).not.toHaveBeenCalled();
  for (const q of host.calls) {
    expect(q).toMatchObject({ room, generation: 1,
      device: host.signals.find(s => s.staff === q.staff)?.device });
    expect(q.id).toMatch(/^[\da-f-]{36}$/);
  }
  host.state.busy = true;
  fireEvent.change(member.getByLabelText("输入消息"), { target: { value: "有序消息🌱" } });
  fireEvent.click(member.getByRole("button", { name: "发送" }));
  await waitFor(() => expect(customer.read().messages[0]?.delivered).toBe(true));
  expect(operator.getByText("有序消息🌱")).toBeInTheDocument();
  expect(staff.read().messages).toHaveLength(1);
  await act(async () => { await staff.logs(); });
  expect(staff.read().rows?.[0]?.result).toBe("成功");
  expect(await staff.linkQuality()).toMatchObject({ rtt: 17, bandwidth: 1024 });
  await act(async () => host.codex());
  await waitFor(() => expect(host.tool).toHaveBeenCalledOnce());
  await waitFor(() => expect(staff.assistance.read().history[0]).toMatchObject({
    source: "agent", result: { ok: true },
  }));
  expect(invoke).toHaveBeenCalledWith("support_codex_reply", expect.objectContaining({
    id: "isolated", result: expect.objectContaining({ ok: true }),
  }));
  expect(host.frames.filter(f => f.channel === "assist").length).toBeGreaterThan(5);
  expect(host.signals.some(s => s.sdp || s.action === "restart")).toBe(false);
  for (const side of [operator, member])
    expect(side.getByText("加密连接")).toHaveAttribute("title", "MossNet");
  for (const [path, label] of [
    ["direct", "MossNet 直连"], ["public", "MossNet 公益中继"],
    ["manual", "MossNet 手动中继"], ["unknown", "MossNet"],
  ]) {
    await act(async () => {
      host.left.deliver({ ...open, path });
      host.right.deliver({ ...open, path });
    });
    for (const side of [operator, member]) {
      const badge = side.getByText("加密连接");
      expect(badge).toHaveAttribute("title", label);
      expect(badge).toHaveAccessibleName("加密连接，" + label);
    }
  }
  fireEvent.click(member.getByRole("button", { name: "结束支持" }));
  expect(customer.read().stage).toBe("idle");
  expect(host.left.id).toBe("");
});

it("图片自动接收，普通附件待确认；同代断开重建后继续接收并核对字节", async () => {
  const h = bridge();
  const staff = client(true), member = client(false);
  await member.prepare();
  await member.run("poll");
  await member.run("accept");
  await staff.run("poll");
  await waitFor(() => expect(staff.read().stage).toBe("online"));
  expect(staff.assistance.read().ready).toBe(false);
  const image = new Uint8Array(chunk + 39);
  image.set([137, 80, 78, 71, 13, 10, 26, 10]);
  member.edit({ text: "截图", file: new File([image], "screen.png", {type: "image/png"}) });
  member.post();
  await waitFor(() => expect(staff.read().messages[0]?.file?.status).toBe("done"));
  const bytes = new Uint8Array(chunk * 9 + 33).fill(42);
  staff.edit({ text: "附件", file: new File([bytes], "example.zip") });
  staff.post();
  await waitFor(() => expect(member.read().messages[1]?.file?.status).toBe("offered"));
  const incoming = member.read().messages[1];
  h.state.holdFile = true;
  member.conversation!.control(incoming.id, "accept");
  await waitFor(() => expect(incoming.file?.offset).toBe(chunk));
  expect(h.state.fileBlocks).toBeGreaterThan(1);
  const first = h.left.id;
  h.left.deliver(closed);
  h.right.deliver(closed);
  await waitFor(() => expect(member.read().stage).toBe("reconnecting"));
  const checkpoint = h.frames.length;
  h.state.holdFile = false;
  await staff.run("poll");
  await member.run("poll");
  await waitFor(() => expect(incoming.file?.status).toBe("done"));
  expect(h.left.id).not.toBe(first);
  expect(member.connectionGeneration).toBe(1);
  const firstResumed = h.frames.slice(checkpoint).find(f => f.channel === "file" &&
    f.binary && atob(f.data).startsWith(incoming.id));
  const packet = Uint8Array.from(atob(firstResumed!.data), c => c.charCodeAt(0));
  expect(new DataView(packet.buffer).getUint32(36)).toBe(chunk);
  expect(Buffer.compare(Buffer.from(await incoming.file!.blob!.arrayBuffer()), bytes)).toBe(0);
  expect(h.signals.some(s => s.action === "restart")).toBe(false);
  expect(rtc).not.toHaveBeenCalled();
});

it("暂离、换代和重开保持房间锁，恢复聊天不恢复工具同意，拒绝时停止", async () => {
  const h = bridge();
  const first = client(false);
  await first.prepare();
  await first.run("poll");
  await first.run("accept", undefined, desktopAgreement);
  await waitFor(() => expect(first.read().stage).toBe("online"));
  const old = h.left.id;
  h.left.deliver({ ...open, path: "direct" });
  await waitFor(() => expect(first.read().route).toBe("direct"));
  h.state.away = true;
  await first.run("poll");
  expect(first.read().stage).toBe("reconnecting");
  expect(first.read().route).toBeUndefined();
  h.state.away = false;
  h.state.generation++;
  await first.run("poll");
  await waitFor(() => expect(first.read().stage).toBe("online"));
  expect(h.left.id).not.toBe(old);
  expect(first.read().route).toBe("mossnet");
  expect(first.connectionGeneration).toBe(2);
  first.dispose();
  h.state.mossnet = false;
  const resumed = client(false);
  await resumed.prepare(true);
  await resumed.run("poll");
  expect(resumed.read().stage).toBe("reconnecting");
  expect(h.left.id).toBe("");
  h.state.mossnet = true;
  await resumed.run("poll");
  await waitFor(() => expect(resumed.read().stage).toBe("online"));
  expect(resumed.read().needsPermission).toBe(true);
  expect(resumed.assistance.read().ready).toBe(false);
  expect(h.signals.filter(q => q.action === "accept")).toHaveLength(1);
  expect(h.signals.some(q => q.action === "restart")).toBe(false);
  expect(rtc).not.toHaveBeenCalled();
  h.state.deny = true;
  h.state.generation++;
  await resumed.run("poll");
  await waitFor(() => expect(resumed.read().stage).toBe("denied"));
  expect(resumed.assistance.read().ready).toBe(false);
});
