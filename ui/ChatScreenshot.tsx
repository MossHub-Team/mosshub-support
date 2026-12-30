import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Scissors } from "lucide-react";
import { MediaDialog } from "./ChatImagePreview";
import { maxFile } from "./chatImage";
import {
  pixelPoint,
  selection,
  screenshotFile,
  takeFrame,
  type Region,
} from "./screenshot";

function Crop({
  frame,
  close,
  accept,
}: {
  frame: HTMLCanvasElement;
  close: () => void;
  accept: (file: File) => void;
}) {
  const container = useRef<HTMLDivElement>(null);
  const start = useRef<{ x: number; y: number } | null>(null);
  const [region, setRegion] = useState<Region>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const { width, height } = region ?? frame;
  useLayoutEffect(() => {
    container.current!.appendChild(frame);
    return () => frame.remove();
  }, [frame]);
  async function done() {
    if (!width || !height || busy) return;
    setBusy(true);
    try {
      const file = await screenshotFile(frame, region);
      // The session or dialog may have been closed during PNG encoding.
      if (!container.current) return;
      if (file.size > maxFile) setError("截图超过 32 MB，请缩小选区");
      else accept(file);
    } catch {
      setError("截图处理失败，请重新框选");
    } finally {
      if (container.current) setBusy(false);
    }
  }
  return (
    <MediaDialog label="截取画面" close={close}>
      <div className="media-bar">
        <bdi>
          {error || (region ? "" : "拖动框选 · ") + width + " × " + height}
        </bdi>
        {region && (
          <button
            disabled={busy}
            onClick={() => {
              setRegion(undefined);
              setError("");
            }}
          >
            整张
          </button>
        )}
        <button onClick={close}>取消</button>
        <button
          className="media-confirm"
          disabled={busy || !width || !height}
          onClick={done}
        >
          完成
        </button>
      </div>
      <div className="media-stage media-crop">
        <div
          className="crop-surface"
          style={{
            width: "min(100cqw, " + (100 * frame.width) / frame.height + "cqh)",
          }}
          onPointerDown={(event) => {
            if (busy || event.button !== 0 || !event.isPrimary) return;
            setError("");
            event.currentTarget.setPointerCapture(event.pointerId);
            start.current = pixelPoint(frame, event);
            setRegion(selection(start.current, start.current));
          }}
          onPointerMove={(event) => {
            if (
              start.current &&
              event.currentTarget.hasPointerCapture(event.pointerId)
            )
              setRegion(selection(start.current, pixelPoint(frame, event)));
          }}
          onPointerUp={(event) => {
            if (
              !start.current ||
              !event.currentTarget.hasPointerCapture(event.pointerId)
            )
              return;
            const rect = selection(start.current, pixelPoint(frame, event));
            setRegion(rect);
            if (!rect.width || !rect.height) setError("请拖动框选范围");
          }}
          onLostPointerCapture={() => {
            start.current = null;
          }}
        >
          <div ref={container} />
          {region && region.width > 0 && region.height > 0 && (
            <div
              className="crop-area"
              style={{
                left: (100 * region.x) / frame.width + "%",
                top: (100 * region.y) / frame.height + "%",
                width: (100 * region.width) / frame.width + "%",
                height: (100 * region.height) / frame.height + "%",
              }}
            />
          )}
        </div>
      </div>
    </MediaDialog>
  );
}

export function ChatScreenshot({
  disabled,
  attach,
  onError,
}: {
  disabled: boolean;
  attach: (file: File) => void;
  onError: (message: string) => void;
}) {
  const [frame, setFrame] = useState<HTMLCanvasElement>();
  const [picking, setPicking] = useState(false);
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);
  async function pick() {
    if (disabled || request.current || frame) return;
    onError("");
    const controller = new AbortController();
    request.current = controller;
    setPicking(true);
    try {
      const image = await takeFrame(controller.signal);
      if (!controller.signal.aborted) setFrame(image);
    } catch (error) {
      if (
        controller.signal.aborted ||
        (error instanceof DOMException &&
          ["AbortError", "NotAllowedError"].includes(error.name))
      )
        return;
      onError("可用 Win + Shift + S 截图后按 Ctrl + V 粘贴");
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setPicking(false);
    }
  }
  return (
    <>
      <button
        type="button"
        className="mh-button mh-quiet"
        onClick={pick}
        disabled={disabled || picking}
        title={disabled ? "请先发送或移除已有附件" : "截取本机画面"}
      >
        <Scissors size={16} />
        截图
      </button>
      {frame && (
        <Crop
          frame={frame}
          close={() => setFrame(undefined)}
          accept={(file) => {
            setFrame(undefined);
            attach(file);
          }}
        />
      )}
    </>
  );
}
