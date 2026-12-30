import { expect, it, vi } from "vitest";
import { Conversation, type Message } from "./conversation";
import { chatImageType } from "./chatImage";
import { chunk } from "./wire";

function wire() {
  const packets: Array<string | ArrayBuffer> = [];
  const channel = {
    readyState: "open",
    send(data: string | ArrayBuffer) {
      packets.push(data);
    },
  } as RTCDataChannel;
  return {
    channel,
    packets,
    receive(data: unknown) {
      channel.onmessage?.call(channel, { data } as MessageEvent);
    },
  };
}

it.each([
  ["a.PNG", "", "image/png"],
  ["截图.JPEG", "application/octet-stream", "image/jpeg"],
  ["image", "image/webp", "image/webp"],
  ["image.jpg", "image/jpg", "image/jpeg"],
  ["photo.gif", "image/gif", "image/gif"],
  ["photo.bmp", "image/bmp", "image/bmp"],
  ["photo.avif", "image/avif", "image/avif"],
  ["photo.png.exe", "image/png", undefined],
  ["vector.svg", "image/svg+xml", undefined],
  ["photo.png", "text/html", undefined],
  ["photo.svg", "image/png", undefined],
  ["data.zip", "", undefined],
])("图片分类 %s (%s)", (name, type, result) => {
  expect(chatImageType({ name, type })).toBe(result);
});

it("旧版直连自动接收图片，重复通知只请求一次，断开后从下一块续传", () => {
  const changed = vi.fn();
  const receiver = new Conversation(changed, vi.fn());
  const id = crypto.randomUUID();
  const incoming = JSON.stringify({
    kind: "message",
    id,
    text: "",
    file: { name: "截图.png", type: "", size: chunk + 1 },
  });
  const first = wire();
  receiver.attach(first.channel);
  first.receive(incoming);
  first.receive(incoming);
  expect(changed).toHaveBeenCalledTimes(1);
  expect(changed).toHaveBeenCalledWith(
    [
      expect.objectContaining({
        file: expect.objectContaining({ status: "running", type: "image/png" }),
      }),
    ],
    true,
  );
  expect(first.packets.map((p) => JSON.parse(String(p)).kind)).toEqual([
    "ack",
    "next",
    "ack",
  ]);
  const block = new Uint8Array(chunk + 40);
  block.set(new TextEncoder().encode(id));
  block.set([137, 80, 78, 71, 13, 10, 26, 10], 40);
  first.receive(block.buffer);
  receiver.attach();
  const resumed = wire();
  receiver.attach(resumed.channel);
  expect(resumed.packets.map((p) => JSON.parse(String(p)))).toEqual([
    { kind: "next", id, offset: chunk },
  ]);
  new DataView(block.buffer).setUint32(36, chunk);
  resumed.receive(block.buffer.slice(0, 41));
  expect(changed.mock.lastCall?.[0][0].file).toMatchObject({
    status: "done",
    blob: { size: chunk + 1 },
  });
});

it("仅普通文件等待手动接收，拒绝伪装成图片的非图像数据", () => {
  const changed = vi.fn();
  const receiver = new Conversation(changed, vi.fn());
  const link = wire();
  receiver.attach(link.channel);
  const id = crypto.randomUUID();
  for (const name of ["说明.pdf", "下载.png.exe", "截图.png"]) {
    link.receive(
      JSON.stringify({
        kind: "message",
        id: name === "截图.png" ? id : crypto.randomUUID(),
        text: "",
        file: { name, type: "image/png", size: 4 },
      }),
    );
  }
  const block = new Uint8Array(44);
  block.set(new TextEncoder().encode(id));
  link.receive(block.buffer);
  expect(link.packets.map((p) => JSON.parse(String(p)).kind)).toEqual([
    "ack",
    "ack",
    "ack",
    "next",
    "cancel",
  ]);
  expect(
    changed.mock.lastCall?.[0].map((m: Message) => m.file?.status),
  ).toEqual(["offered", "offered", "cancelled"]);
});

it("只自动续传已接收的附件，断点以收件端为准，最后的确认也能补发", () => {
  let messages: Message[] = [];
  const receiver = new Conversation((rows) => {
    messages = rows;
  }, vi.fn());
  const id = crypto.randomUUID(),
    waiting = crypto.randomUUID(),
    cancelled = crypto.randomUUID();
  const packet = (offset: number, size: number) => {
    const bytes = new Uint8Array(size + 40);
    bytes.set(new TextEncoder().encode(id));
    new DataView(bytes.buffer).setUint32(36, offset);
    return bytes.buffer;
  };
  const first = wire();
  receiver.attach(first.channel);
  for (const key of [id, waiting, cancelled]) {
    first.receive(
      JSON.stringify({
        kind: "message",
        id: key,
        text: "",
        file: { name: "文件.bin", type: "", size: chunk + 3 },
      }),
    );
  }
  receiver.control(id, "accept");
  receiver.control(cancelled, "accept");
  first.receive(packet(0, chunk));
  receiver.attach();
  receiver.control(cancelled, "cancel");
  const resumed = wire();
  receiver.attach(resumed.channel);
  const requests = (link: ReturnType<typeof wire>) =>
    link.packets.map((p) => JSON.parse(String(p)));
  expect(requests(resumed)).toEqual([
    { kind: "next", id, offset: chunk },
    { kind: "cancel", id: cancelled },
  ]);
  resumed.receive(packet(0, chunk));
  expect(messages[0].file?.offset).toBe(chunk);
  resumed.receive(packet(chunk, 3));
  expect(messages[0].file?.blob?.size).toBe(chunk + 3);
  expect(messages.map((m) => m.file?.status)).toEqual([
    "done",
    "offered",
    "cancelled",
  ]);
  const last = wire();
  receiver.attach(last.channel);
  expect(requests(last)).toEqual([
    { kind: "next", id, offset: chunk + 3 },
    { kind: "cancel", id: cancelled },
  ]);
});

it("通道在发送瞬间关闭，不留下会在重连后重复发送的消息", () => {
  const changed = vi.fn(),
    disconnected = vi.fn();
  const chat = new Conversation(changed, disconnected);
  const link = wire();
  link.channel.send = () => {
    throw new Error("closed");
  };
  chat.attach(link.channel);
  expect(chat.post({ text: "尚未发出" })).toBe(false);
  expect(disconnected).toHaveBeenCalledOnce();
  const next = wire();
  chat.attach(next.channel);
  expect(next.packets).toEqual([]);
  expect(changed).not.toHaveBeenCalled();
});

it("确认丢失时重发只产生一条消息，旧通道不再接收数据", () => {
  let out: Message[] = [],
    incoming: Message[] = [];
  const update = vi.fn((rows: Message[]) => {
    incoming = rows;
  });
  const sender = new Conversation((rows) => {
    out = rows;
  }, vi.fn());
  const receiver = new Conversation(update, vi.fn());
  const a = wire(),
    b = wire(),
    c = wire(),
    d = wire();
  sender.attach(a.channel);
  receiver.attach(b.channel);
  expect(sender.post({ text: "收到吗" })).toBe(true);
  b.receive(a.packets[0]);
  sender.attach(c.channel);
  receiver.attach(d.channel);
  expect(a.channel.onmessage).toBeNull();
  expect(out[0].delivered).toBe(false);
  d.receive(c.packets[0]);
  c.receive(d.packets[0]);
  expect(out[0].delivered).toBe(true);
  expect(incoming).toHaveLength(1);
  expect(update).toHaveBeenCalledOnce();
  sender.clear();
  receiver.clear();
  const fresh = wire();
  sender.attach(fresh.channel);
  expect(fresh.packets).toEqual([]);
});

it("取消未确认的附件后，重新连接不会再次发送接收邀请", () => {
  let sent: Message[] = [];
  const sender = new Conversation((rows) => {
    sent = rows;
  }, vi.fn());
  sender.attach(wire().channel);
  expect(
    sender.post({ text: "", file: new File(["demo"], "sample.txt") }),
  ).toBe(true);
  sender.control(sent[0].id, "cancel");
  const retry = wire();
  sender.attach(retry.channel);
  expect(sent[0].file?.blob).toBeUndefined();
  expect(retry.packets.map((p) => JSON.parse(String(p)).kind)).toEqual([
    "cancel",
  ]);
});
