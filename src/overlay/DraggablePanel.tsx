import React, { useEffect, useRef, useState } from "react";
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
  const [dragging, setDragging] = useState(false);
  const cleanupRef = useRef<(() => void) | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const measureObserverRef = useRef<ResizeObserver | null>(null);
  const dragRef = useRef<{
    startX: number;
    startY: number;
    origX: number;
    origY: number;
    visualWidth: number;
    visualHeight: number;
    wasBottomAnchored: boolean;
  } | null>(null);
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
    const rect = panelRef.current?.getBoundingClientRect();
    dragRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      // Start from the currently rendered layout coordinate so automatic scaling
      // and viewport remapping never cause a drag jump.
      origX: pos.x,
      // Bottom-anchored panels (y < 0) switch to normal top coordinates from the
      // current visual top so dragging starts without a jump.
      origY: bottomAnchored && rect ? rect.top : pos.y,
      visualWidth: rect?.width ?? 0,
      visualHeight: rect?.height ?? 0,
      wasBottomAnchored: bottomAnchored,
    };
    let dragActivated = !isLiveDrag;
    if (dragActivated) {
      setDragging(true);
    }

    const onMouseMove = (ev: MouseEvent) => {
      if (!dragRef.current) return;
      const dx = ev.clientX - dragRef.current.startX;
      const dy = ev.clientY - dragRef.current.startY;
      if (!dragActivated) {
        if (Math.hypot(dx, dy) < 3) return;
        dragActivated = true;
        setDragging(true);
        document.body.style.cursor = "grabbing";
        onDragStateChange?.(true);
      }
      let liveWidth = dragRef.current.visualWidth;
      let liveHeight = dragRef.current.visualHeight;
      const liveNode = panelRef.current;
      if (
        liveNode &&
        typeof window.getComputedStyle === "function" &&
        window.getComputedStyle(liveNode).position === "fixed"
      ) {
        const liveRect = liveNode.getBoundingClientRect();
        if (liveRect.width > 0 && liveRect.height > 0) {
          liveWidth = liveRect.width;
          liveHeight = liveRect.height;
        }
      }
      const canClampReal =
        !dragRef.current.wasBottomAnchored &&
        liveWidth > 0 &&
        liveWidth <= window.innerWidth &&
        liveHeight > 0 &&
        liveHeight <= window.innerHeight;
      const maxX = Math.max(0, window.innerWidth - (canClampReal ? liveWidth : 40));
      const maxY = Math.max(0, window.innerHeight - (canClampReal ? liveHeight : 32));
      const nx = Math.min(maxX, Math.max(0, dragRef.current.origX + dx));
      const ny = Math.min(maxY, Math.max(0, dragRef.current.origY + dy));
      onMove(panelKey, { x: Math.round(nx), y: Math.round(ny) });
    };

    let ended = false;
    const finishDrag = () => {
      if (ended) return;
      ended = true;
      dragRef.current = null;
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", finishDrag);
      window.removeEventListener("blur", finishDrag);
      cleanupRef.current = null;
      if (dragActivated) {
        setDragging(false);
        document.body.style.cursor = "";
        if (isLiveDrag) {
          onDragStateChange?.(false);
          onDragEnd?.();
        }
      }
    };

    cleanupRef.current = finishDrag;
    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseup", finishDrag);
    window.addEventListener("blur", finishDrag);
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
          : dragging
            ? "ring-2 ring-sky-400/80 shadow-2xl z-40 cursor-grabbing select-none"
            : liveDragEnabled
              ? "cursor-default select-none"
              : ""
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
