import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
  type PointerEvent,
  type KeyboardEvent,
} from "react";
import { v4 as uuid } from "uuid";
import type { AvatarAction, AvatarGesture } from "@getpaseo/protocol/avatar-gesture";
import { useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { useHostFeature } from "@/runtime/host-features";
import { useSessionStore } from "@/stores/session-store";
import {
  createGestureRecognizer,
  portraitPoint,
  keyboardGesture,
  type ContactSample,
} from "../../public/sunny-avatar/gestures.mjs";
import type { AvatarController } from "../../public/sunny-avatar/renderer.mjs";
import type { AvatarScope } from "./model";
import { createAvatarPresenceLease } from "./presence-lease";

export function useAvatarGesture(
  scope: AvatarScope,
  controller: RefObject<AvatarController | null>,
) {
  const { agentId, leadAgentId, workspaceId } = scope;
  const client = useHostRuntimeClient(scope.serverId);
  const connected = useHostRuntimeIsConnected(scope.serverId);
  // COMPAT(avatarActions): added after0.16.5; remove after2027-05-20 when host floor includes natural touches.
  const naturalSupported = useHostFeature(scope.serverId, "avatarActions");
  const legacySupported = useHostFeature(scope.serverId, "avatarGestures");
  const supported = naturalSupported || legacySupported;
  const generation = useSessionStore(
    (state) => state.sessions[scope.serverId]?.clientGeneration ?? 0,
  );
  const visible = useRef(false);
  const visibilityGeneration = useRef(0);
  const current = useRef<{
    leaseId: string;
    sequence: number;
    setEnabled(enabled: boolean): void;
    readyForInput(): Promise<number | null>;
  } | null>(null);
  const [error, setError] = useState(false);
  const [needsUpgrade, setNeedsUpgrade] = useState(false);
  const [incomplete, setIncomplete] = useState(false);
  const [viewVisible, setViewVisible] = useState(false);
  const [pending, setPending] = useState(0);
  const outstanding = useRef(new Set<string>());
  const complete = useRef<(gesture: AvatarAction, fromContact: boolean) => void>(() => {});
  const contact = useRef<(region: AvatarAction["region"] | null) => void>(() => {});
  contact.current = (region) => {
    if (region) setIncomplete(false);
    controller.current?.setContact(region);
  };
  const progress = useRef<(sample: ContactSample | null) => void>(() => {});
  progress.current = (sample) => controller.current?.updateContact(sample);
  const recognizer = useMemo(
    () =>
      createGestureRecognizer(
        (gesture, fromContact) => complete.current(gesture, fromContact),
        (region) => contact.current(region),
        () => setIncomplete(true),
        (sample) => progress.current(sample),
      ),
    [],
  );
  useEffect(() => {
    if (!incomplete) return;
    const timer = setTimeout(() => setIncomplete(false), 3000);
    return () => clearTimeout(timer);
  }, [incomplete]);
  useEffect(() => {
    setError(false);
    setNeedsUpgrade(false);
    setIncomplete(false);
    outstanding.current.clear();
    setPending(0);
    recognizer.setEnabled(visible.current);
    if (!client || !connected || !supported) return;
    const leaseId = uuid();
    const binding = {
      leaseId,
      sequence: 0,
      readyForInput: () => lease.readyForInput(),
      setEnabled: (value: boolean) => lease.setEnabled(value),
    };
    const lease = createAvatarPresenceLease(
      { agentId, leadAgentId, workspaceId },
      leaseId,
      (input) => {
        return client.updateAvatarPresence({ ...input, interactionOnly: true });
      },
    );
    current.current = binding;
    lease.setEnabled(visible.current);
    return () => {
      current.current = null;
      recognizer.cancel();
      recognizer.setEnabled(false);
      lease.dispose();
    };
  }, [
    client,
    connected,
    supported,
    scope.serverId,
    workspaceId,
    agentId,
    leadAgentId,
    generation,
    recognizer,
  ]);
  complete.current = (gesture, fromContact) => {
    if (!visible.current) return;
    setIncomplete(false);
    controller.current?.reactToGesture(gesture, fromContact);
    const binding = current.current;
    if (!binding || !client || !connected || !supported) {
      setNeedsUpgrade(connected && !supported);
      setError(true);
      return;
    }
    const legacy = (action: AvatarAction): action is AvatarGesture =>
      action.kind === "head_stroke" || action.kind === "cheek_poke";
    if (!naturalSupported && !legacy(gesture)) {
      setNeedsUpgrade(true);
      setError(true);
      return;
    }
    setNeedsUpgrade(false);
    const event = {
      leaseId: binding.leaseId,
      sequence: ++binding.sequence,
      eventId: uuid(),
      gesture,
    };
    outstanding.current.add(event.eventId);
    setPending(outstanding.current.size);
    const sentGeneration = visibilityGeneration.current;
    void (async () => {
      const expiresAt = await binding.readyForInput();
      if (
        current.current !== binding ||
        !visible.current ||
        sentGeneration !== visibilityGeneration.current
      )
        return;
      if (!expiresAt || expiresAt <= Date.now())
        throw new Error("Avatar interaction view lease unavailable");
      if (naturalSupported) await client.sendAvatarAction({ ...event, contextualReply: true });
      // COMPAT(avatarLegacyInput): added after0.16.5; remove writer after2027-05-20.
      // Preserve established gestures exactly. Never rename a new action for an old host.
      else if (legacy(gesture)) await client.sendAvatarGesture({ ...event, gesture });
      if (
        current.current === binding &&
        binding.sequence === event.sequence &&
        sentGeneration === visibilityGeneration.current
      )
        setError(false);
    })()
      .catch(() => {
        if (
          current.current === binding &&
          binding.sequence === event.sequence &&
          visible.current &&
          sentGeneration === visibilityGeneration.current
        )
          setError(true);
      })
      .finally(() => {
        if (
          current.current === binding &&
          visible.current &&
          sentGeneration === visibilityGeneration.current
        ) {
          outstanding.current.delete(event.eventId);
          setPending(outstanding.current.size);
        }
      });
  };
  const point = (event: PointerEvent<HTMLCanvasElement>) => {
    const display = portraitPoint(
      event.clientX,
      event.clientY,
      event.currentTarget.getBoundingClientRect(),
    );
    return display && controller.current ? controller.current.mapPoint(display) : display;
  };
  return {
    error,
    incomplete,
    requiresUpdate: needsUpgrade,
    pending,
    viewVisible,
    setVisible(value: boolean) {
      if (visible.current !== value) visibilityGeneration.current++;
      visible.current = value;
      setViewVisible(value);
      if (!value) {
        outstanding.current.clear();
        setPending(0);
        setError(false);
        setNeedsUpgrade(false);
        setIncomplete(false);
      }
      recognizer.setEnabled(value);
      current.current?.setEnabled(value);
    },
    onPointerDown(event: PointerEvent<HTMLCanvasElement>) {
      if (!event.isPrimary || event.button !== 0) return;
      const rect = event.currentTarget.getBoundingClientRect();
      if (
        recognizer.begin(
          event.pointerId,
          point(event),
          performance.now(),
          Math.min(rect.width, rect.height),
        )
      )
        event.currentTarget.setPointerCapture(event.pointerId);
    },
    onPointerMove(event: PointerEvent<HTMLCanvasElement>) {
      recognizer.move(event.pointerId, point(event), performance.now());
    },
    onPointerUp(event: PointerEvent<HTMLCanvasElement>) {
      recognizer.end(event.pointerId, point(event), performance.now());
    },
    onPointerCancel(event: PointerEvent<HTMLCanvasElement>) {
      recognizer.cancel(event.pointerId);
    },
    onLostPointerCapture(event: PointerEvent<HTMLCanvasElement>) {
      recognizer.cancel(event.pointerId);
    },
    onBlur() {
      recognizer.cancel();
    },
    onKeyDown(event: KeyboardEvent<HTMLCanvasElement>) {
      if (event.repeat || event.altKey || event.ctrlKey || event.metaKey) return;
      const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
      if (keyboardGesture(key)) {
        event.preventDefault();
        recognizer.key(key);
      }
    },
  };
}
