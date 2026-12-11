"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { Entity, ServerMessage, SourceStatus } from "./types";
import type { Bounds, EventLayer, GeoEvent } from "./intelligence";

export const SERVER_URL = process.env.NEXT_PUBLIC_SERVER_URL ?? "http://localhost:4000";
const STREAM_URL = SERVER_URL.replace(/^http/, "ws").replace(/\/$/, "") + "/stream";
export type Connection = "connecting" | "live" | "reconnecting" | "locked";
type Subscription = { bounds: Bounds; layers: ("aircraft" | "ships" | EventLayer)[] };

export function useStream(onSnapshot: (entities: Entity[], events: GeoEvent[]) => void, token: string, enabled = true) {
  const [connection, setConnection] = useState<Connection>("connecting");
  const [sources, setSources] = useState<Record<string, SourceStatus>>({});
  const callback = useRef(onSnapshot);
  const socket = useRef<WebSocket | null>(null);
  const subscription = useRef<Subscription | null>(null);
  useEffect(() => { callback.current = onSnapshot; }, [onSnapshot]);

  const subscribe = useCallback((next: Subscription) => {
    const old = subscription.current;
    if (old?.bounds.join(",") === next.bounds.join(",") && old.layers.join(",") === next.layers.join(",")) return;
    subscription.current = next;
    if (socket.current?.readyState === WebSocket.OPEN) socket.current.send(JSON.stringify({ kind: "subscribe", ...next, token }));
  }, [token]);

  useEffect(() => {
    if (!enabled) return;
    let retry = 0;
    let timer: ReturnType<typeof setTimeout>;
    let stopped = false;
    const connect = () => {
      setConnection("connecting");
      const ws = new WebSocket(STREAM_URL);
      socket.current = ws;
      ws.onopen = () => {
        if (subscription.current) ws.send(JSON.stringify({ kind: "subscribe", ...subscription.current, token }));
      };
      ws.onmessage = (ev) => {
        if (stopped) return;
        try {
          const msg = JSON.parse(ev.data) as ServerMessage;
          if (msg.kind === "snapshot") {
            retry = 0;
            setConnection("live");
            callback.current(msg.entities, msg.events ?? []);
          } else if (msg.kind === "status") setSources(msg.sources);
        } catch { /* ignore malformed frames */ }
      };
      ws.onclose = (event) => {
        if (stopped) return;
        if (event.code === 1008) { setConnection("locked"); return; }
        setConnection("reconnecting");
        timer = setTimeout(connect, Math.min(20_000, 750 * 2 ** Math.min(8, retry++)) + Math.random() * 400);
      };
      ws.onerror = () => ws.close();
    };
    connect();
    return () => {
      stopped = true;
      clearTimeout(timer);
      socket.current?.close();
      socket.current = null;
    };
  }, [enabled, token]);

  return { connection, sources, subscribe };
}

