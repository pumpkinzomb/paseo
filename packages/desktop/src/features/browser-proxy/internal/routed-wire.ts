import { randomUUID } from "node:crypto";
import type { WebContents, IpcMainInvokeEvent } from "electron";
import type { TunnelReadyLimits, TunnelWireConnection } from "./tunnel-transport.js";

const FRAME_LIMIT = 256 * 1024;
const ROUTE_LIMIT = 32;
const ACK_TIMEOUT_MS = 10_000;

export type RoutedBrowserTarget = { type: "routed"; originServerId: string; serverId: string };
export type RoutedWireEvent =
  | { kind: "open"; routeId: string; target: RoutedBrowserTarget }
  | { kind: "send"; routeId: string; frameId: string; bytes: Uint8Array }
  | { kind: "close"; routeId: string };

type RoutedWireReply =
  | { kind: "ready"; routeId: string; limits: TunnelReadyLimits }
  | { kind: "data"; routeId: string; bytes: Uint8Array }
  | { kind: "ack"; routeId: string; frameId: string }
  | { kind: "close"; routeId: string };

function validLimit(n: unknown, max: number): n is number {
  return typeof n === "number" && Number.isSafeInteger(n) && n > 0 && n <= max;
}

export function createRoutedWireBroker(
  emit: (contents: WebContents, event: RoutedWireEvent) => void,
) {
  const routes = new Map<
    string,
    {
      contents: WebContents;
      frame: WebContents["mainFrame"];
      accept: (reply: RoutedWireReply) => void;
      close: () => void;
    }
  >();
  return {
    open(contents: WebContents, target: RoutedBrowserTarget): Promise<TunnelWireConnection> {
      if (contents.isDestroyed() || routes.size >= ROUTE_LIMIT)
        return Promise.reject(new Error("Routed browser proxy is unavailable"));
      return new Promise((resolve, reject) => {
        const routeId = randomUUID();
        const frame = contents.mainFrame;
        const binary = new Set<(bytes: Uint8Array) => void>();
        const closing = new Set<(error?: Error) => void>();
        const writes = new Map<
          string,
          { resolve: () => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }
        >();
        let ready = false;
        let ended = false;
        const timer = setTimeout(
          () => close(new Error("Remote browser tunnel timed out")),
          ACK_TIMEOUT_MS + 5000,
        );
        const destroy = () => close(new Error("Remote browser window disconnected"));
        const navigate = (
          event: { isSameDocument?: boolean; isMainFrame?: boolean },
          _url: string,
          inPlace: boolean,
          isMainFrame: boolean,
        ) => {
          if ((event.isMainFrame ?? isMainFrame) && !(event.isSameDocument ?? inPlace)) destroy();
        };
        function close(error = new Error("Remote browser tunnel closed")) {
          if (ended) return;
          ended = true;
          clearTimeout(timer);
          routes.delete(routeId);
          contents.removeListener("destroyed", destroy);
          contents.removeListener("render-process-gone", destroy);
          contents.removeListener("did-start-navigation", navigate);
          try {
            emit(contents, { kind: "close", routeId });
          } catch {}
          if (!ready) reject(error);
          for (const pending of writes.values()) {
            clearTimeout(pending.timer);
            pending.reject(error);
          }
          writes.clear();
          for (const fn of closing) fn(error);
          closing.clear();
          binary.clear();
        }
        routes.set(routeId, {
          contents,
          frame,
          close,
          accept(reply) {
            if (reply.kind === "close") {
              close();
              return;
            }
            if (reply.kind === "ready" && !ready) {
              const limits = reply.limits;
              if (
                !limits ||
                !validLimit(limits.maxFramePayloadBytes, FRAME_LIMIT - 32) ||
                !validLimit(limits.initialStreamWindowBytes, 8 * 1024 * 1024) ||
                !validLimit(limits.initialConnectionWindowBytes, 64 * 1024 * 1024)
              ) {
                close(new Error("Invalid remote browser tunnel limits"));
                return;
              }
              ready = true;
              clearTimeout(timer);
              resolve({
                ready: limits,
                sendBinary: (bytes) =>
                  new Promise<void>((done, fail) => {
                    if (ended || bytes.byteLength > FRAME_LIMIT || writes.size >= 64) {
                      fail(new Error("Remote browser frame could not be sent"));
                      return;
                    }
                    const frameId = randomUUID();
                    const timer = setTimeout(
                      () => close(new Error("Remote browser frame timed out")),
                      ACK_TIMEOUT_MS,
                    );
                    writes.set(frameId, { resolve: done, reject: fail, timer });
                    try {
                      emit(contents, { kind: "send", routeId, frameId, bytes });
                    } catch {
                      destroy();
                    }
                  }),
                onBinary: (fn) => {
                  binary.add(fn);
                  return () => binary.delete(fn);
                },
                onClose: (fn) => {
                  if (ended) {
                    fn();
                    return () => {};
                  }
                  closing.add(fn);
                  return () => closing.delete(fn);
                },
                close,
              });
            } else if (
              reply.kind === "data" &&
              ready &&
              reply.bytes instanceof Uint8Array &&
              reply.bytes.byteLength <= FRAME_LIMIT
            ) {
              for (const fn of binary) fn(reply.bytes);
            } else if (reply.kind === "ack" && typeof reply.frameId === "string") {
              const pending = writes.get(reply.frameId);
              if (!pending) return;
              writes.delete(reply.frameId);
              clearTimeout(pending.timer);
              pending.resolve();
            } else {
              close(new Error("Invalid remote browser frame"));
            }
          },
        });
        contents.once("destroyed", destroy);
        contents.once("render-process-gone", destroy);
        contents.on("did-start-navigation", navigate);
        try {
          emit(contents, { kind: "open", routeId, target });
        } catch {
          destroy();
        }
      });
    },
    accept(event: IpcMainInvokeEvent, raw: unknown) {
      if (!raw || typeof raw !== "object") return;
      const reply = raw as RoutedWireReply;
      if (typeof reply.routeId !== "string") return;
      const route = routes.get(reply.routeId);
      if (
        !route ||
        event.sender !== route.contents ||
        event.senderFrame !== route.frame ||
        event.senderFrame !== event.sender.mainFrame
      )
        return;
      route.accept(reply);
    },
    dispose() {
      for (const route of routes.values()) route.close();
    },
  };
}
