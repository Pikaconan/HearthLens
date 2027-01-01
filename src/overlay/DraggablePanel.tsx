import React, { useCallback, useEffect, useRef } from "react";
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
  directDrag?: boolean;
  onDragMotion?: (moving: boolean) => void;
  onDragStateChange?: (dragging: boolean) => void;
  onDragCancelRegister?: (cancel: (() => void) | null) => void;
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
  directDrag = false,
  onDragMotion,
  onDragStateChange,
  onDragCancelRegister,
  registerInteractiveTarget,
  children,
}) => {
  const pos = layout[panelKey];
  const cleanupRef = useRef<(() => void) | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const measureObserverRef = useRef<ResizeObserver | null>(null);
  const bottomAnchored = pos.y < 0;

  const lastSize = useRef<{ width: number; height: number } | null>(null);
  const reportMeasuredSize = useCallback((node: HTMLDivElement) => {
    if (!onPanelMeasure || cleanupRef.current) return;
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
    if (width <= 0 || height <= 0) return;
    if (lastSize.current?.width === width && lastSize.current.height === height) return;
    lastSize.current = { width, height };
    onPanelMeasure(panelKey, width, height);
  }, [onPanelMeasure, panelKey]);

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

    // Cache visual dimensions (including scale) and viewport before the first
    // style write. Neither the mousemove nor the frame path reads layout.
    const maxX = Math.max(0, Math.floor(window.innerWidth - rect.width));
    const maxY = Math.max(0, Math.floor(window.innerHeight - rect.height));
    const clamp = (): PanelPosition => ({
      x: Math.max(0, Math.min(maxX, origin.x + dx)),
      y: Math.max(0, Math.min(maxY, origin.y + dy)),
    });
    const originalTransform = node.style.transform;
    const paint = () => {
      frame = undefined;
      const next = clamp();
      node.style.transform = `translate3d(${next.x - origin.x}px, ${next.y - origin.y}px, 0) scale(${scale})`;
    };
    const track = (ev: MouseEvent) => {
      dx = ev.clientX - startX;
      dy = ev.clientY - startY;
      if (!moved && Math.hypot(dx, dy) >= (isLiveDrag ? 3 : 1)) {
        moved = true;
        measureObserverRef.current?.unobserve(node);
        node.dataset.dragging = "true";
        onDragMotion?.(true);
        document.body.style.cursor = "grabbing";
      }
    };
    const onMouseMove = (ev: MouseEvent) => {
      track(ev);
      if (!moved) return;
      // On ProMotion, non-key WKWebView delivers mouse events faster than rAF.
      if (directDrag) paint();
      else if (frame === undefined) frame = window.requestAnimationFrame(paint);
    };

    const cancelIfHidden = () => {
      if (document.hidden) finishDrag();
    };
    const finishDrag = (ev?: Event) => {
      if (cleanupRef.current !== finishDrag) return;
      cleanupRef.current = null;
      onDragCancelRegister?.(null);
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", finishDrag);
      window.removeEventListener("blur", finishDrag);
      window.removeEventListener("pagehide", finishDrag);
      document.removeEventListener("visibilitychange", cancelIfHidden);
      if (frame !== undefined) window.cancelAnimationFrame(frame);
      if (ev instanceof MouseEvent) track(ev);
      if (moved) {
        delete node.dataset.dragging;
        node.style.transform = originalTransform;
        if (node.isConnected) measureObserverRef.current?.observe(node);
        onDragMotion?.(false);
      }
      document.body.style.cursor = cursor;
      onDragStateChange?.(false);
      // Cleanup on unmount or a new lock is cancellation, not a stale save.
      if (moved && ev && node.isConnected) {
        const next = clamp();
        onMove(panelKey, { x: Math.round(next.x), y: Math.round(next.y) });
        onDragEnd?.();
      }
    };

    cleanupRef.current = finishDrag;
    // Expose an argument-free cancel so the host can abort an in-flight drag
    // (for example when the overlay window hides) without a mouseup event.
    onDragCancelRegister?.(() => finishDrag());
    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseup", finishDrag);
    window.addEventListener("blur", finishDrag);
    window.addEventListener("pagehide", finishDrag);
    document.addEventListener("visibilitychange", cancelIfHidden);
  };

  const liveDragEnabled = locked && !positionLocked;

  // A new callback ref on each game tick would disconnect, measure and
  // re-observe every panel even if only a timer changed.
  const setPanelNode = useCallback((node: HTMLDivElement | null) => {
    panelRef.current = node;
    measureObserverRef.current?.disconnect();
    measureObserverRef.current = null;
    if (node && onPanelMeasure && !cleanupRef.current) {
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
  }, [liveDragEnabled, onPanelMeasure, panelKey, registerInteractiveTarget, reportMeasuredSize]);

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
