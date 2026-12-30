// The original protocols use just this ordered subset of RTCDataChannel.
// The signed connection chunk receives a room-bound IPC callback, never a token.
export interface OrderedChannel {
  readonly label: string;
  readonly readyState: RTCDataChannelState;
  readonly bufferedAmount: number;
  binaryType: BinaryType;
  bufferedAmountLowThreshold: number;
  onmessage: ((event: MessageEvent) => void) | null;
  onbufferedamountlow: ((event: Event) => void) | null;
  onopen: ((event: Event) => void) | null;
  onclose: ((event: Event) => void) | null;
  send(data: string): void;
  send(data: ArrayBuffer): void;
  close(): void;
}

const labels = {
  chat: "mosshub-support-v1",
  file: "mosshub-files-v2",
  assist: "mosshub-assist-v1",
};
type Lane = keyof typeof labels;
type Frame = { channel: Lane; binary: boolean; data: string };
type Session = { id: string; room: string; generation: number };
type Instruction =
  | { action: "start" | "close" }
  | { action: "poll"; waitMs: number }
  | { action: "send"; frames: Frame[] };
export type NetRequest = Session & Instruction;
export type NetReply = {
  ok: boolean;
  state: "connecting" | "open" | "closed";
  code?: string;
  frames?: Frame[];
  path?: string;
  rttMs?: number;
  upKbps?: number;
  buffered?: number;
};
export type NetCall = (request: NetRequest) => Promise<NetReply>;
export type MossNetPath = "direct" | "public" | "manual" | "mossnet";

const maxFrame = 128 * 1024;
const maxBatch = 192 * 1024;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
const pause = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

function encode(bytes: Uint8Array) {
  let raw = "";
  for (let i = 0; i < bytes.length; i += 8192)
    raw += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(raw);
}

function decode(frame: Frame) {
  if (
    typeof frame.binary !== "boolean" ||
    typeof frame.data !== "string" ||
    frame.data.length > 4 * Math.ceil(maxFrame / 3)
  ) throw Error("protocol");
  const raw = atob(frame.data);
  if (raw.length > maxFrame) throw Error("protocol");
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return frame.binary ? bytes.buffer : decoder.decode(bytes);
}

class LaneChannel implements OrderedChannel {
  readonly label: string;
  readyState: RTCDataChannelState = "open";
  binaryType: BinaryType = "arraybuffer";
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;
  onopen: OrderedChannel["onopen"] = null;
  onmessage: OrderedChannel["onmessage"] = null;
  onclose: OrderedChannel["onclose"] = null;
  onbufferedamountlow: OrderedChannel["onbufferedamountlow"] = null;

  constructor(
    readonly name: Lane,
    private enqueue: (channel: LaneChannel, data: string | ArrayBuffer) => void,
  ) {
    this.label = labels[name];
  }

  send(data: string | ArrayBuffer) {
    if (this.readyState !== "open") throw Error("closed");
    this.enqueue(this, data);
  }

  receive(frame: Frame) {
    if (this.readyState === "open" && this.onmessage)
      this.onmessage(new MessageEvent("message", { data: decode(frame) }));
  }

  drain(size: number) {
    const before = this.bufferedAmount;
    this.bufferedAmount -= size;
    if (this.readyState === "open" && before > this.bufferedAmountLowThreshold &&
        this.bufferedAmount <= this.bufferedAmountLowThreshold)
      this.onbufferedamountlow?.(new Event("bufferedamountlow"));
  }

  close() {
    // A customer without tool consent closes only the optional assistance lane.
    if (this.readyState === "closed") return;
    this.readyState = "closed";
    this.onclose?.(new Event("close"));
    this.onmessage = this.onopen = this.onclose = this.onbufferedamountlow = null;
  }
}

type Pending = { lane: LaneChannel; frame: Frame; size: number };
type Hooks = {
  open(chat: OrderedChannel, file: OrderedChannel, assist: OrderedChannel, path: MossNetPath): void;
  pathChanged?(path: MossNetPath): void;
  failed(reason: "lost" | "failed" | "timeout" | "denied"): void;
};

export class MossNetLink {
  private readonly session: Session;
  private stopped = false;
  private opened = false;
  private writing = false;
  private readonly outgoing: Pending[] = [];
  private queued = 0;
  private stats?: Pick<NetReply, "rttMs" | "upKbps" | "buffered">;
  private readonly lanes = {
    chat: new LaneChannel("chat", (lane, data) => this.enqueue(lane, data)),
    file: new LaneChannel("file", (lane, data) => this.enqueue(lane, data)),
    assist: new LaneChannel("assist", (lane, data) => this.enqueue(lane, data)),
  };

  constructor(
    room: string,
    generation: number,
    private call: NetCall,
    private hooks: Hooks,
  ) {
    this.session = { id: crypto.randomUUID(), room, generation };
  }

  private request(command: Instruction) {
    return this.call({ ...this.session, ...command });
  }

  private release() {
    void this.request({ action: "close" }).catch(() => {});
  }

  close() {
    if (this.stopped) return;
    this.stopped = true;
    this.outgoing.length = 0;
    this.queued = 0;
    for (const lane of Object.values(this.lanes)) lane.close();
    this.release();
  }

  private fail(code: unknown) {
    if (this.stopped) return;
    const reason = String(code).toLowerCase();
    this.hooks.failed(
      reason === "denied" || reason === "expired" ? "denied" :
      reason === "timeout" ? "timeout" : this.opened ? "lost" : "failed",
    );
    this.close();
  }

  quality() {
    if (!this.opened || this.stopped) throw Error("offline");
    const measured = (n?: number) =>
      n !== undefined && Number.isFinite(n) && n >= 0
        ? Math.min(2147483647, Math.round(n))
        : -1;
    return {
      kind: "link" as const,
      rtt: measured(this.stats?.rttMs),
      bandwidth: measured(this.stats?.upKbps),
      queued: measured(this.stats?.buffered === undefined
        ? undefined
        : this.stats.buffered + this.queued),
    };
  }

  async start() {
    try {
      let reply = await this.request({ action: "start" });
      let path: MossNetPath | undefined;
      // A close during startup can reach the host before registration.
      if (this.stopped) return this.release();
      while (!this.stopped) {
        const { ok, state, frames } = reply;
        if (ok && state === "open") {
          this.stats = { rttMs: reply.rttMs, upKbps: reply.upKbps, buffered: reply.buffered };
          const actual = reply.path === "direct" || reply.path === "public" || reply.path === "manual"
            ? reply.path : "mossnet";
          if (!this.opened) {
            this.opened = true;
            this.hooks.open(this.lanes.chat, this.lanes.file, this.lanes.assist, actual);
          } else if (actual !== path) {
            this.hooks.pathChanged?.(actual);
          }
          path = actual;
        }
        // A final ordered receipt may arrive together with the close.
        if (this.opened && frames) {
          for (const frame of frames) {
            if (this.stopped) return;
            if (!Object.prototype.hasOwnProperty.call(labels, frame.channel))
              throw Error("protocol");
            this.lanes[frame.channel].receive(frame);
          }
        }
        if (this.stopped) return;
        if (!ok || (state !== "open" && (this.opened || state !== "connecting")))
          return this.fail(reply.code);
        // A full local host pipe can reject a poll before enqueue. Keep the
        // accepted link and its single reader while native capacity recovers.
        for (;;) {
          reply = await this.request({ action: "poll", waitMs: 450 });
          if (this.stopped || reply.ok || reply.code !== "busy" || reply.state === "closed") break;
          await pause(50);
          if (this.stopped) return;
        }
      }
    } catch (err) {
      this.fail(err);
    }
  }

  private enqueue(lane: LaneChannel, data: string | ArrayBuffer) {
    if (!this.opened || this.stopped) throw Error("closed");
    const binary = typeof data !== "string";
    const bytes = binary ? new Uint8Array(data) : encoder.encode(data);
    const size = bytes.length;
    if (size > maxFrame || this.queued + size > 2 * 1024 * 1024 ||
        this.outgoing.length >= 1024) throw Error("overflow");
    const frame = { channel: lane.name, binary, data: encode(bytes) };
    this.outgoing.push({ lane, frame, size });
    this.queued += size;
    lane.bufferedAmount += size;
    if (!this.writing) {
      this.writing = true;
      queueMicrotask(() => void this.flush());
    }
  }

  private async flush() {
    try {
      while (!this.stopped && this.outgoing.length) {
        let bytes = 0;
        const batch: Pending[] = [];
        for (const item of this.outgoing) {
          if (batch.length === 64 || bytes + item.size > maxBatch) break;
          batch.push(item);
          bytes += item.size;
        }
        // Only an explicit busy response guarantees zero enqueued frames.
        // Unknown outcomes go through the original conversation/tool receipts.
        let delay = 25;
        for (;;) {
          const frames = batch.filter(x => x.lane.readyState === "open").map(x => x.frame);
          if (!frames.length) break;
          const reply = await this.request({ action: "send", frames });
          if (this.stopped) return;
          if (reply.ok && reply.state === "open") {
            if (this.stats && reply.buffered !== undefined) this.stats.buffered = reply.buffered;
            break;
          }
          if (reply.ok || reply.code !== "busy" || reply.state === "closed")
            return this.fail(reply.code);
          await pause(delay);
          if (this.stopped) return;
          delay = Math.min(250, delay * 2);
        }
        this.outgoing.splice(0, batch.length);
        this.queued -= bytes;
        for (const item of batch) item.lane.drain(item.size);
      }
    } catch (err) {
      this.fail(err);
    } finally {
      this.writing = false;
    }
  }
}
