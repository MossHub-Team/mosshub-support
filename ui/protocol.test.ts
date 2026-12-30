import { Blob as NodeBlob, File as NodeFile } from "node:buffer";
import { webcrypto } from "node:crypto";
import {
  CompressionStream as Zip,
  DecompressionStream as Unzip,
  ReadableStream as Stream,
} from "node:stream/web";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Conversation, type Message } from "./conversation";
import { chunk, shrink, unpack, makePacket } from "./wire";

beforeEach(() => {
  vi.stubGlobal("crypto", webcrypto);
  vi.stubGlobal("File", NodeFile);
  vi.stubGlobal("Blob", NodeBlob);
  vi.stubGlobal("CompressionStream", Zip);
  vi.stubGlobal("DecompressionStream", Unzip);
  vi.stubGlobal("ReadableStream", Stream);
});
afterEach(() => vi.unstubAllGlobals());

const peers = () => {
  let out: Message[] = [],
    received: Message[] = [];
  const dropped = vi.fn();
  const tx = new Conversation((m) => {
      out = m;
    }, dropped),
    rx = new Conversation((m) => {
      received = m;
    }, dropped);
  const textFrames: Array<string | ArrayBuffer> = [],
    blocks: Array<ArrayBuffer> = [],
    feedback: Array<Record<string, unknown>> = [];
  let hold = false,
    corrupt = false;
  function connect() {
    const pair = (label: string) => {
      const a = {
        label,
        readyState: "open",
        bufferedAmount: 0,
      } as RTCDataChannel;
      const b = {
        label,
        readyState: "open",
        bufferedAmount: 0,
      } as RTCDataChannel;
      a.send = (data: unknown) => {
        if (typeof data !== "string" && !(data instanceof ArrayBuffer))
          throw new Error("unexpected frame");
        if (label === "mosshub-files-v2" && data instanceof ArrayBuffer) {
          blocks.push(data);
          if (corrupt) {
            new Uint8Array(data)[data.byteLength - 1] ^= 1;
            corrupt = false;
          }
          if (hold) return;
        } else textFrames.push(data);
        queueMicrotask(() => b.onmessage?.call(b, { data } as MessageEvent));
      };
      b.send = (data: unknown) => {
        if (typeof data === "string") feedback.push(JSON.parse(data));
        queueMicrotask(() => a.onmessage?.call(a, { data } as MessageEvent));
      };
      return [a, b];
    };
    const [x, y] = pair("mosshub-support-v1"),
      [u, v] = pair("mosshub-files-v2");
    tx.attach(x, u);
    rx.attach(y, v);
  }
  connect();
  return {
    tx,
    rx,
    dropped,
    textFrames,
    blocks,
    feedback,
    out: () => out,
    received: () => received,
    hold(value: boolean) {
      hold = value;
    },
    breakNext() {
      corrupt = true;
    },
    disconnect() {
      tx.attach();
      rx.attach();
    },
    connect,
    close() {
      tx.clear();
      rx.clear();
    },
  };
};
const wait = (fn: () => boolean) =>
  vi.waitFor(() => expect(fn()).toBe(true), { timeout: 4000, interval: 10 });
const postFile = async (
  p: ReturnType<typeof peers>,
  size: number,
  name = "sample.log",
) => {
  const bytes = new Uint8Array(size).fill(65);
  expect(p.tx.post({ text: "", file: new File([bytes], name) })).toBe(true);
  await wait(() => !!p.received()[0]?.file);
  expect(p.blocks).toHaveLength(0);
  p.rx.control(p.received()[0].id, "accept");
  return bytes;
};

it("图片自动传输，断线重连后校验原始字节，不影响普通附件的确认", async () => {
  const p = peers();
  try {
    p.hold(true);
    const bytes = new Uint8Array(chunk * 7 + 27);
    bytes.set([137, 80, 78, 71, 13, 10, 26, 10]);
    const name = "窗口".repeat(96) + ".PNG";
    expect(p.tx.post({ text: "说明", file: new File([bytes], name) })).toBe(
      true,
    );
    expect(
      p.tx.post({ text: "", file: new File(["notes"], "notes.txt") }),
    ).toBe(true);
    await wait(() => p.blocks.length >= 4 && p.received().length === 2);
    expect(p.received()[0].file).toMatchObject({
      status: "running",
      type: "image/png",
    });
    expect(p.received()[0].file!.name).toMatch(/\.PNG$/);
    expect(p.received()[1].file?.status).toBe("offered");
    p.disconnect();
    p.hold(false);
    p.connect();
    await wait(() => p.out()[0].file?.status === "done");
    const file = p.received()[0].file!;
    expect(file.blob?.type).toBe("image/png");
    expect(
      Buffer.from(await file.blob!.arrayBuffer()).equals(Buffer.from(bytes)),
    ).toBe(true);
    expect(p.received()[1].file?.status).toBe("offered");
    expect(p.dropped).not.toHaveBeenCalled();
  } finally {
    p.close();
  }
});

it("批量发送后累计确认，长消息压缩且保持顺序，校验原件", async () => {
  const p = peers();
  try {
    const src = await postFile(p, chunk * 16 + 91);
    const text = "这是用于测试的长消息。".repeat(120);
    p.tx.post({ text });
    p.tx.post({ text: "下一条" });
    await wait(
      () => p.out()[0].file?.status === "done" && p.out()[2]?.delivered,
    );
    expect(p.blocks.length).toBe(17);
    expect(p.blocks.reduce((sum, x) => sum + x.byteLength, 0)).toBeLessThan(
      src.length / 10,
    );
    expect(
      p.textFrames.some(
        (x) => x instanceof ArrayBuffer && new Uint8Array(x)[0] === 0xff,
      ),
    ).toBe(true);
    expect(
      p
        .received()
        .slice(1)
        .map((m) => m.text),
    ).toEqual([text, "下一条"]);
    expect(p.feedback.filter((f) => f.kind === "next").length).toBeLessThan(17);
    expect(
      Buffer.from(await p.received()[0].file!.blob!.arrayBuffer()).equals(
        Buffer.from(src),
      ),
    ).toBe(true);
    expect(p.dropped).not.toHaveBeenCalled();
  } finally {
    p.close();
  }
});

it("接收方无响应时限制在途数据，取消后不再发送，已压缩格式保持原字节", async () => {
  const p = peers();
  try {
    p.hold(true);
    await postFile(p, chunk * 32, "sample.zip");
    await wait(() => p.blocks.length >= 4);
    expect(p.blocks.length).toBe(4);
    expect(p.blocks[0].byteLength).toBe(chunk + 40);
    p.disconnect();
    p.rx.control(p.received()[0].id, "cancel");
    p.hold(false);
    p.connect();
    await wait(() => p.out()[0].file?.status === "cancelled");
    expect(p.blocks).toHaveLength(4);
  } finally {
    p.close();
  }
});

it("传输中断只恢复已确认部分，未确认的在途数据不丢失", async () => {
  const p = peers();
  try {
    p.hold(true);
    const original = await postFile(p, chunk * 12 + 53, "data.zip");
    await wait(() => p.blocks.length >= 4);
    p.disconnect();
    p.hold(false);
    p.connect();
    await wait(() => p.out()[0].file?.status === "done");
    expect(p.received()).toHaveLength(1);
    expect(
      Buffer.from(await p.received()[0].file!.blob!.arrayBuffer()).equals(
        Buffer.from(original),
      ),
    ).toBe(true);
  } finally {
    p.close();
  }
});

it("最终摘要有误时不交付，自动重新传输原始内容", async () => {
  const p = peers();
  try {
    p.breakNext();
    const src = await postFile(p, 5120);
    await wait(() => p.dropped.mock.calls.length === 1);
    expect(p.received()[0].file?.blob).toBeUndefined();
    p.disconnect();
    p.connect();
    await wait(() => p.out()[0].file?.status === "done");
    expect(p.blocks[1].byteLength).toBe(src.length + 40 + 32);
    expect(
      Buffer.from(await p.received()[0].file!.blob!.arrayBuffer()).equals(
        Buffer.from(src),
      ),
    ).toBe(true);
  } finally {
    p.close();
  }
});

it("解压数据必须与当前分块的实际长度一致", async () => {
  const huge = await shrink(new Uint8Array(chunk * 4));
  const packet = makePacket(crypto.randomUUID(), 0, huge, true);
  await expect(unpack(packet, chunk, false)).rejects.toThrow();
});
