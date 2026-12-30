import { afterEach, expect, it, vi } from "vitest";
import { MossNetLink, type NetRequest, type NetReply, type OrderedChannel } from "./mossnet";

const open: NetReply = { ok: true, state: "open" };
const closed: NetReply = { ok: true, state: "closed" };
const busy: NetReply = { ok: false, state: "open", code: "busy" };
const room = "1a0cba2b-f157-4e25-8dfd-b422a64ef480";

afterEach(() => vi.useRealTimers());

it("发送保序限批，宿主队满整批退避，不影响轮询和最后一批回执", async () => {
  vi.useFakeTimers();
  const order: string[] = [];
  const pending: NonNullable<NetReply["frames"]>[] = [];
  let writing = 0, polls = 0;
  let finish!: (reply: NetReply) => void;
  const low = vi.fn();
  const link = new MossNetLink(room, 1, async (q) => {
    if (q.action === "start") return open;
    if (q.action === "poll") {
      if (++polls === 1) return busy;
      return new Promise<NetReply>(resolve => { finish = resolve; });
    }
    if (q.action === "send") {
      expect(++writing).toBe(1);
      pending.push(q.frames);
      await new Promise(done => setTimeout(done, 1));
      writing--;
      return pending.length === 1 ? busy : open;
    }
    return closed;
  }, {
    open(chat, file) {
      chat.onmessage = e => order.push(e.data);
      file.bufferedAmountLowThreshold = 1024;
      file.onbufferedamountlow = low;
      for (let n = 0; n < 65; n++) chat.send(String(n));
      for (let n = 0; n < 3; n++) file.send(new Uint8Array(96000).buffer);
      expect(file.bufferedAmount).toBe(288000);
    },
    failed(reason) { order.push(reason); },
  });
  const task = link.start();
  await vi.advanceTimersByTimeAsync(100);
  expect(polls).toBe(2);
  expect(pending.map(b => b.length)).toEqual([64,64,3,1]);
  expect(pending[0]).toEqual(pending[1]);
  const chat = pending.slice(1).flat().filter(f => !f.binary).map(f => Number(atob(f.data)));
  expect(chat).toEqual(Array.from({length:65}, (_,i) => i));
  expect(low).toHaveBeenCalledOnce();
  finish({ ...closed, frames: [{ channel: "chat", binary:false, data:btoa("receipt") }] });
  await task;
  expect(order).toEqual(["receipt", "lost"]);
});

it("未知发送结果只中断一次，不自动重发协助命令，不处理迟到的旧帧", async () => {
  const events = vi.fn();
  let finish!: (reply: NetReply) => void;
  const seen: NetRequest[] = [];
  const failed = vi.fn();
  const link = new MossNetLink(room, 3, async q => {
    seen.push(q);
    if (q.action === "poll") return new Promise<NetReply>(resolve => { finish = resolve; });
    if (q.action === "send") throw Error("unknown");
    return q.action === "start" ? open : closed;
  }, {
    open(_chat, _file, assist) {
      assist.onmessage = events;
      assist.send("action");
    },
    failed,
  });
  const task=link.start();
  await vi.waitFor(()=>expect(failed).toHaveBeenCalledOnce());
  finish({ ...open, frames: [{ channel:"assist", binary:false, data:btoa("late") }] });
  await task;
  expect(events).not.toHaveBeenCalled();
  expect(seen.map(q=>q.action)).toEqual(["start","poll","send","close"]);
});

it("启动中退出仅关闭原链接，迟到成功不会激活业务", async () => {
  let finish!: (reply: NetReply) => void;
  const seen: NetRequest[] = [];
  const ready = vi.fn<(chat: OrderedChannel)=>void>();
  const failed = vi.fn();
  const link = new MossNetLink(room, 4, async q => {
    seen.push(q);
    if (q.action === "start") return new Promise<NetReply>(resolve => { finish = resolve; });
    return closed;
  }, {open: ready, failed});
  const task = link.start();
  link.close();
  finish(open);
  await task;
  expect(ready).not.toHaveBeenCalled();
  expect(failed).not.toHaveBeenCalled();
  expect(seen.map(q=>q.action)).toEqual(["start","close","close"]);
  expect(new Set(seen.map(q=>q.id)).size).toBe(1);
});
