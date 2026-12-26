import { useCallback, useRef, useState } from 'react';
import { HistorySnapshot, PhotoshopLayer } from '../types/photoshop';

const MAX_HISTORY = 50;

let snapCounter = 0;
function nextSnapId(): string { return `snap-${++snapCounter}-${Date.now()}`; }

/** Info for each history state shown in the History panel */
export interface HistoryStateInfo {
  index: number;
  label: string;
  timestamp: number;
  thumbnail: string;
}

/** Generate a small thumbnail representation of visible layers.
 *  Uses colored rectangles since Image loading is async and this must be sync. */
const THUMB_COLORS = ['#3b82f6', '#10b981', '#f59e0b', '#ef4444', '#8b5cf6', '#ec4899', '#06b6d4', '#84cc16'];
export function createThumbnailFromLayers(layers: PhotoshopLayer[]): string {
  const size = 32;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) return '';
  ctx.fillStyle = '#1e293b';
  ctx.fillRect(0, 0, size, size);
  const visibleLayers = layers.filter(l => l.visible && l.layerType !== 'group');
  if (visibleLayers.length === 0) return canvas.toDataURL('image/png');
  // Stack colored rectangles bottom-to-top to represent layer composition
  const layerH = Math.max(2, (size - 2) / visibleLayers.length);
  visibleLayers.forEach((layer, i) => {
    ctx.globalAlpha = Math.max(0.3, layer.opacity);
    ctx.fillStyle = THUMB_COLORS[i % THUMB_COLORS.length];
    const y = size - 2 - (i + 1) * layerH;
    ctx.fillRect(2, Math.max(1, y), size - 4, layerH - 1);
  });
  return canvas.toDataURL('image/png');
}

export function useHistory() {
  const [history, setHistory] = useState<HistorySnapshot[]>([]);
  const [historyIndex, setHistoryIndex] = useState(-1);
  const historyIndexRef = useRef(-1);

  const updateIndex = useCallback((fn: number | ((prev: number) => number)) => {
    setHistoryIndex(prev => {
      const next = typeof fn === 'function' ? (fn as (p: number) => number)(prev) : fn;
      historyIndexRef.current = next;
      return next;
    });
  }, []);

  const pushSnapshot = useCallback((layers: PhotoshopLayer[], label: string) => {
    const currentIdx = historyIndexRef.current;
    setHistory(prev => {
      const base = prev.slice(0, currentIdx + 1);
      const snap: HistorySnapshot = {
        id: nextSnapId(),
        label,
        timestamp: Date.now(),
        layers: JSON.parse(JSON.stringify(layers)),
      };
      const next = [...base, snap];
      if (next.length > MAX_HISTORY) next.shift();
      return next;
    });
    updateIndex(prev => Math.min(prev + 1, MAX_HISTORY - 1));
  }, [updateIndex]);

  const undo = useCallback((currentLayers: PhotoshopLayer[]): PhotoshopLayer[] | null => {
    const idx = historyIndexRef.current;
    if (idx < 0) return null;
    const target = history[idx];
    if (!target) return null;
    // Snapshots are taken before each change, so the screen's own state is not stored yet. Keep it for Redo.
    if (idx === history.length - 1) {
      const current: HistorySnapshot = {
        id: nextSnapId(),
        label: 'auto-save',
        timestamp: Date.now(),
        layers: JSON.parse(JSON.stringify(currentLayers)),
      };
      setHistory(prev => [...prev, current]);
    }
    updateIndex(idx - 1);
    return JSON.parse(JSON.stringify(target.layers));
  }, [history, updateIndex]);

  const redo = useCallback((): PhotoshopLayer[] | null => {
    const idx = historyIndexRef.current;
    const target = history[idx + 2];
    if (!target) return null;
    updateIndex(idx + 1);
    return JSON.parse(JSON.stringify(target.layers));
  }, [history, updateIndex]);

  const jumpToState = useCallback((targetIdx: number): PhotoshopLayer[] | null => {
    const idx = historyIndexRef.current;
    if (targetIdx < 0 || targetIdx >= history.length) return null;
    if (targetIdx === idx + 1) return null;
    const target = history[targetIdx];
    if (!target) return null;
    updateIndex(targetIdx - 1);
    return JSON.parse(JSON.stringify(target.layers));
  }, [history, updateIndex]);

  const getHistoryList = useCallback((): HistoryStateInfo[] => {
    return history.map((snap, i) => ({
      index: i,
      label: snap.label,
      timestamp: snap.timestamp,
      thumbnail: createThumbnailFromLayers(snap.layers),
    }));
  }, [history]);

  const clearHistory = useCallback(() => {
    setHistory([]);
    setHistoryIndex(-1);
    historyIndexRef.current = -1;
  }, []);

  return {
    history,
    historyIndex,
    pushSnapshot,
    undo,
    redo,
    jumpToState,
    getHistoryList,
    canUndo: historyIndex >= 0,
    canRedo: historyIndex < history.length - 2,
    clearHistory,
  };
}
