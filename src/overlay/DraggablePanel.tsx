import React, { useEffect, useRef } from "react";
import { GripHorizontal } from "lucide-react";
import {
  type OverlayPanelKey,
  type OverlayPanelLayout,
  type PanelPosition,
} from "../types/tracker";
import { type OverlayTargets } from "./targets";

export interface PanelControls {
  layout: OverlayPanelLayout;
  locked: boolean;
  positionLocked: boolean;
  scale: number;
  viewportHeight?: number;
  onPanelMeasure?: (key: OverlayPanelKey, width: number, height: number) => void;
  onMove: (key: OverlayPanelKey, pos: PanelPosition) => void;
  onDragEnd?: () => void;
  onDragStateChange?: (dragging: boolean) => void;
  registerInteractiveTarget?: OverlayTargets["registerInteractiveTarget"];
}

interface DraggablePanelProps extends PanelControls {
  panelKey: OverlayPanelKey;
  title: string;
  opaque?: boolean;
  children: React.ReactNode;
}

export const DraggablePanel: React.FC<DraggablePanelProps> = ({
  panelKey,
  layout,
  locked,
  positionLocked,
  scale,
  onPanelMeasure,
  title,
  opaque = false,
  onMove,
  onDragEnd,
  onDragStateChange,
  registerInteractiveTarget,
  children,
}) => {
  const pos = layout[panelKey];
  const cleanupRef = useRef<(() => void) | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const measureObserverRef = useRef<ResizeObserver | null>(null);
  const bottomAnchored = pos.y < 0;

  const reportMeasuredSize = (node: HTMLDivElement | null) => {
    if (!node || !onPanelMeasure) return;
    // Skip synthetic test harnesses without the overlay stylesheet loaded;
    // real fixed panels report their true unscaled DOM box via ResizeObserver.
    if (
      typeof window !== "undefined" &&
      typeof window.getComputedStyle === "function" &&
      window.getComputedStyle(node).position !== "fixed"
    ) {
      return;
    }
    const width = node.offsetWidth;
    const height = node.offsetHeight;
    if (width > 0 && height > 0) onPanelMeasure(panelKey, width, height);
  };

  useEffect(() => {
    return () => {
      cleanupRef.current?.();
      cleanupRef.current = null;
      measureObserverRef.current?.disconnect();
      measureObserverRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (positionLocked && locked) {
      cleanupRef.current?.();
    }
  }, [positionLocked, locked]);

  const startDrag = (e: React.MouseEvent, isLiveDrag: boolean) => {
    if (e.button !== 0) return;
    if (isLiveDrag) {
      if (!locked || positionLocked) return;
      if (e.detail >= 2) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest("button, a, input, select, textarea, [data-no-drag='true']")) {
        return;
      }
      if (target && target.scrollHeight > target.clientHeight && target.offsetWidth > target.clientWidth) {
        const rect = target.getBoundingClientRect();
        if (e.clientX >= rect.left + (target.clientLeft + target.clientWidth) * scale) {
          return;
        }
      }
    } else if (locked) {
      return;
    }
    e.preventDefault();
    e.stopPropagation();

    cleanupRef.current?.();
    const node = panelRef.current;
    if (!node) return;
    const rect = node.getBoundingClientRect();
    const origin = {
      x: pos.x,
      y: bottomAnchored ? rect.top : pos.y,
    };
    const startX = e.clientX;
    const startY = e.clientY;
    const cursor = document.body.style.cursor;
    let moved = false;
    let frame: number | undefined;
    let dx = 0;
    let dy = 0;
    // Reserve the hotspot before the live-drag threshold. A 30 Hz cursor
    // sample can otherwise switch back to click-through between down and move.
    onDragStateChange?.(true);

    const clamp = (size: DOMRect): PanelPosition => {
      const maxX = Math.max(0, Math.floor(window.innerWidth - size.width));
      const maxY = Math.max(0, Math.floor(window.innerHeight - size.height));
      return {
        x: Math.max(0, Math.min(maxX, Math.round(origin.x + dx))),
        y: Math.max(0, Math.min(maxY, Math.round(origin.y + dy))),
      };
    };
    const paint = () => {
      frame = undefined;
      const next = clamp(rect);
      // CSS translation precedes scale, so pointer deltas stay in CSS pixels.
      // Leave React's left/top/bottom and transform origin intact until commit.
      node.style.translate = `${next.x - origin.x}px ${next.y - origin.y}px`;
    };
    const track = (ev: MouseEvent) => {
      dx = ev.clientX - startX;
      dy = ev.clientY - startY;
      if (!moved && Math.hypot(dx, dy) >= (isLiveDrag ? 3 : 1)) {
        moved = true;
        node.style.willChange = "translate";
        node.style.zIndex = "40";
        document.body.style.cursor = "grabbing";
      }
    };
    const onMouseMove = (ev: MouseEvent) => {
      track(ev);
      if (moved && frame === undefined) frame = window.requestAnimationFrame(paint);
    };

    const finishDrag = (ev?: Event) => {
      if (cleanupRef.current !== finishDrag) return;
      cleanupRef.current = null;
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", finishDrag);
      window.removeEventListener("blur", finishDrag);
      window.removeEventListener("pagehide", finishDrag);
      if (frame !== undefined) window.cancelAnimationFrame(frame);
      if (ev instanceof MouseEvent) track(ev);
      node.style.translate = "";
      node.style.willChange = "";
      node.style.zIndex = "";
      document.body.style.cursor = cursor;
      onDragStateChange?.(false);
      // Cleanup on unmount or a new lock is cancellation, not a stale save.
      if (moved && ev && node.isConnected) {
        onMove(panelKey, clamp(node.getBoundingClientRect()));
        onDragEnd?.();
      }
    };

    cleanupRef.current = finishDrag;
    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseup", finishDrag);
    window.addEventListener("blur", finishDrag);
    window.addEventListener("pagehide", finishDrag);
  };

  const liveDragEnabled = locked && !positionLocked;

  const setPanelNode = (node: HTMLDivElement | null) => {
    panelRef.current = node;
    measureObserverRef.current?.disconnect();
    measureObserverRef.current = null;
    if (node && onPanelMeasure) {
      reportMeasuredSize(node);
      if (typeof ResizeObserver !== "undefined") {
        const observer = new ResizeObserver(() => reportMeasuredSize(node));
        observer.observe(node);
        measureObserverRef.current = observer;
      }
    }
    if (liveDragEnabled) {
      registerInteractiveTarget?.(`drag-${panelKey}`)?.(node);
    }
  };

  return (
    <div
      ref={setPanelNode}
      onMouseDown={liveDragEnabled ? (e) => startDrag(e, true) : undefined}
      style={{
        left: `${pos.x}px`,
        ...(bottomAnchored ? { bottom: "8px" } : { top: `${pos.y}px` }),
        transform: `scale(${scale})`,
        transformOrigin: bottomAnchored ? "bottom left" : "top left",
      }}
      className={`fixed rounded-2xl ${opaque ? "opaque-panel" : "glass-panel"} text-slate-100 transition-shadow ${
        !locked
          ? "ring-2 ring-[#2997ff]/70 cursor-move"
          : liveDragEnabled ? "cursor-default select-none" : ""
      }`}
    >
      {!locked && (
        <div
          onMouseDown={(e) => startDrag(e, false)}
          className="flex items-center justify-between border-b border-[#2997ff]/35 bg-[#0071e3]/20 px-2.5 py-1 rounded-t-2xl text-[10px] font-semibold text-sky-200 select-none"
        >
          <span className="flex items-center gap-1">
            <GripHorizontal className="h-3 w-3" /> {title}
          </span>
          <span>拖拽移动</span>
        </div>
      )}
      {children}
    </div>
  );
};
