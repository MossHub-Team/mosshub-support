import {
  type ReactNode,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { Maximize, Minus, Plus, X } from "lucide-react";
import "./chatMedia.css";

export function MediaDialog({
  label,
  close,
  children,
}: {
  label: string;
  close: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return (
    <dialog
      className="chat-media"
      aria-label={label}
      ref={ref}
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
      onKeyDown={(event) => event.stopPropagation()}
    >
      {children}
    </dialog>
  );
}

type Size = { width: number; height: number };
const origin = { x: 0, y: 0 };
const clamp = (distance: number, limit: number) =>
  Math.sign(distance) * Math.min(Math.abs(distance), Math.max(0, limit));

function Viewer({
  url,
  name,
  size,
  close,
}: {
  url: string;
  name: string;
  size: Size;
  close: () => void;
}) {
  const stage = useRef<HTMLDivElement>(null);
  const drag = useRef<{ x: number; y: number } | null>(null);
  const [area, setArea] = useState(size);
  const [zoom, setZoom] = useState<number | null>(null);
  const [pan, setPan] = useState(origin);
  useLayoutEffect(() => {
    const node = stage.current!;
    const resize = () =>
      setArea({ width: node.clientWidth, height: node.clientHeight });
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  const ratio = Math.min(area.width / size.width, area.height / size.height, 8);
  // Avoid resampling screenshot text for a few extra pixels of width.
  const fit = ratio >= 1 && ratio < 1.15 ? 1 : ratio;
  const scale = zoom ?? fit;
  const width = size.width * scale;
  const height = size.height * scale;
  const limitX = (width - area.width) / 2;
  const limitY = (height - area.height) / 2;
  const x = clamp(pan.x, limitX);
  const y = clamp(pan.y, limitY);
  const canPan = limitX > 0.5 || limitY > 0.5;
  const minimum = Math.min(0.1, fit);
  function change(next: number | null, focus = origin) {
    const target = next === null ? null : Math.max(minimum, Math.min(8, next));
    const ratio = (target ?? fit) / scale;
    setZoom(target);
    setPan(
      target === null
        ? origin
        : {
            x: focus.x + (x - focus.x) * ratio,
            y: focus.y + (y - focus.y) * ratio,
          },
    );
  }
  return (
    <MediaDialog label="查看大图" close={close}>
      <div className="media-bar">
        <bdi title={name}>{name}</bdi>
        <button
          aria-label="缩小"
          title="缩小"
          disabled={scale <= minimum}
          onClick={() => change(scale / 1.25)}
        >
          <Minus size={17} />
        </button>
        <button
          title="原始大小"
          aria-label="原始大小"
          className="media-scale"
          onClick={() => change(1)}
        >
          {Math.round(scale * 100)}%
        </button>
        <button
          aria-label="放大"
          title="放大"
          disabled={scale >= 8}
          onClick={() => change(scale * 1.25)}
        >
          <Plus size={17} />
        </button>
        <button
          aria-label="适应窗口"
          title="适应窗口"
          onClick={() => change(null)}
        >
          <Maximize size={16} />
        </button>
        <button aria-label="关闭大图" title="关闭 (Esc)" onClick={close}>
          <X size={19} />
        </button>
      </div>
      <div
        className="media-stage"
        ref={stage}
        onClick={(event) => {
          if (event.target === event.currentTarget) close();
        }}
        onWheel={(event) => {
          if (!event.deltaY) return;
          const rect = event.currentTarget.getBoundingClientRect();
          change(event.deltaY < 0 ? scale * 1.2 : scale / 1.2, {
            x: event.clientX - rect.left - rect.width / 2,
            y: event.clientY - rect.top - rect.height / 2,
          });
        }}
      >
        <img
          src={url}
          alt={name}
          draggable={false}
          style={{
            width,
            height,
            transform: "translate(" + x + "px," + y + "px)",
            cursor: canPan ? "grab" : "zoom-in",
          }}
          onDoubleClick={() =>
            change(zoom === null ? (fit < 1 ? 1 : fit * 2) : null)
          }
          onPointerDown={(event) => {
            if (!canPan || event.button !== 0 || !event.isPrimary) return;
            drag.current = { x: event.clientX - x, y: event.clientY - y };
            event.currentTarget.setPointerCapture(event.pointerId);
          }}
          onPointerMove={(event) => {
            if (
              !drag.current ||
              !event.currentTarget.hasPointerCapture(event.pointerId)
            )
              return;
            setPan({
              x: event.clientX - drag.current.x,
              y: event.clientY - drag.current.y,
            });
          }}
          onLostPointerCapture={() => {
            drag.current = null;
          }}
        />
      </div>
    </MediaDialog>
  );
}

export function ImagePreview({ file, name }: { file: Blob; name: string }) {
  const [url, setUrl] = useState("");
  const [failed, setFailed] = useState(false);
  const [opened, setOpened] = useState<Size>();
  const thumb = useRef<HTMLImageElement>(null);
  useEffect(() => {
    const next = URL.createObjectURL(file);
    setUrl(next);
    setFailed(false);
    setOpened(undefined);
    return () => URL.revokeObjectURL(next);
  }, [file]);
  function open() {
    const img = thumb.current;
    if (img?.naturalWidth && img.naturalHeight)
      setOpened({ width: img.naturalWidth, height: img.naturalHeight });
  }
  if (failed) return <small>图片无法预览</small>;
  if (!url) return null;
  return (
    <>
      <button
        type="button"
        className="chat-thumbnail"
        title={name + " · 双击放大"}
        aria-label={"查看大图 " + name}
        aria-haspopup="dialog"
        onClick={(event) => {
          if (event.detail === 0) open();
        }}
        onDoubleClick={open}
      >
        <img
          src={url}
          ref={thumb}
          alt="图片预览"
          className="support-image"
          draggable={false}
          onError={() => setFailed(true)}
        />
      </button>
      {opened && (
        <Viewer
          url={url}
          name={name}
          size={opened}
          close={() => setOpened(undefined)}
        />
      )}
    </>
  );
}
