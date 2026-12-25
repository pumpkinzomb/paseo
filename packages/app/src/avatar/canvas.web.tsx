import { AvatarActivityLog } from "./activity-log";
import { useAvatarPresence } from "./use-avatar-presence";
import { useAvatarGesture } from "./use-avatar-gesture.web";
import { useTranslation } from "react-i18next";
import { useAvatarExpression } from "./use-avatar-expression";
import { useEffect, useRef, useState } from "react";
import { mountAvatar, type AvatarController } from "../../public/sunny-avatar/renderer.mjs";
import { REGISTERED_TEXTURES } from "../../public/sunny-avatar/textures.mjs";
import { sunnyAssets } from "./assets.web";
import { createAvatarBindingGate } from "./model";
import type { AvatarCanvasProps } from "./canvas-props";

export function AvatarCanvas({
  scope,
  settingsControl,
  phase,
  expressionsSupported,
  presenceSupported = false,
}: AvatarCanvasProps) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const controller = useRef<AvatarController | null>(null);
  const { t } = useTranslation();
  const {
    error: interactionError,
    incomplete,
    requiresUpdate,
    pending,
    viewVisible,
    setVisible,
    ...gestureEvents
  } = useAvatarGesture(scope, controller);
  const latestVisibility = useRef(setVisible);
  latestVisibility.current = setVisible;
  const activity = useAvatarExpression(scope, controller, expressionsSupported);
  const presence = useAvatarPresence(scope, presenceSupported);
  const combinedActivity = (active: boolean) => {
    activity(active);
    presence(active);
  };
  const latestActivity = useRef(combinedActivity);
  latestActivity.current = combinedActivity;
  const latestPhase = useRef(phase);
  latestPhase.current = phase;
  const [failure, setFailure] = useState<string | null>(null);
  const { serverId, workspaceId, agentId, leadAgentId, ownerKey } = scope;
  useEffect(() => {
    if (!canvas.current) return;
    const gate = createAvatarBindingGate();
    const token = gate.bind({ serverId, workspaceId, agentId, leadAgentId, ownerKey });
    setFailure(null);
    void mountAvatar(canvas.current, {
      imageUrl: sunnyAssets.portrait,
      portraitMode: true,
      onActivityChange: (active) => {
        if (gate.accepts(token)) latestActivity.current(active);
      },
      onVisibilityChange: (visible) => {
        if (gate.accepts(token)) latestVisibility.current(visible);
      },
      textures: REGISTERED_TEXTURES.map((texture) =>
        Object.assign({}, texture, { url: sunnyAssets[texture.kind as keyof typeof sunnyAssets] }),
      ),
      onStatus: (message) => {
        if (gate.accepts(token) && !message.startsWith("Ready")) setFailure(message);
      },
    })
      .then((value) => {
        if (!gate.accepts(token)) {
          value.dispose();
          return;
        }
        controller.current = value;
        applyPhase(value, latestPhase.current);
        return null;
      })
      .catch((error) => {
        if (gate.accepts(token))
          setFailure(error instanceof Error ? error.message : "Avatar failed to load.");
      });
    return () => {
      gate.release();
      // Cleanup owns this transition; a disposed older renderer cannot release a new view.
      latestVisibility.current(false);
      latestActivity.current(false);
      controller.current?.dispose();
      controller.current = null;
    };
  }, [serverId, workspaceId, agentId, leadAgentId, ownerKey]);
  useEffect(() => {
    if (controller.current) applyPhase(controller.current, phase);
  }, [phase]);
  return (
    <div
      data-testid="agent-avatar"
      data-phase={phase}
      data-owner={scope.ownerKey}
      style={styles.root}
    >
      <canvas
        ref={canvas}
        role="button"
        tabIndex={0}
        aria-label={t("avatar.touchLabel")}
        aria-keyshortcuts="H P C A D J K Enter Space"
        style={styles.canvas}
        {...gestureEvents}
      />
      <div style={styles.controls}>
        <AvatarActivityLog
          scope={scope}
          visible={viewVisible}
          pending={pending}
          unconfirmed={interactionError}
        />
        {settingsControl}
      </div>
      {interactionError && !failure && (
        <div role="status" style={styles.failure}>
          {t(requiresUpdate ? "avatar.touchUpdateRequired" : "avatar.touchUnavailable")}
        </div>
      )}
      {incomplete && !interactionError && !failure && (
        <div role="status" style={styles.failure}>
          {t("avatar.touchIncomplete")}
        </div>
      )}
      {failure && (
        <div role="alert" style={styles.failure}>
          {failure}
        </div>
      )}
    </div>
  );
}
function applyPhase(controller: AvatarController, phase: AvatarCanvasProps["phase"]) {
  // Only actual assistant output playback enables estimated mouth motion. No microphone telemetry.
  let state: Parameters<AvatarController["setState"]>[0] = "idle";
  if (phase === "speaking") state = "speaking";
  else if (phase === "working" || phase === "starting") state = "thinking";
  else if (phase === "listening" || phase === "permission") state = "listening";
  controller.setState(state);
  // A disconnect relaxes to idle; visibility/retention owns animation lifetime.
  controller.setActive(phase !== "unavailable");
}

const styles = {
  root: {
    position: "relative",
    width: "100%",
    height: "100%",
    minHeight: 0,
    background: "#050708",
  },
  controls: {
    position: "absolute",
    top: 4,
    right: 4,
    display: "flex",
    alignItems: "center",
    gap: 4,
  },
  canvas: { display: "block", width: "100%", height: "100%", touchAction: "none", cursor: "grab" },
  failure: {
    position: "absolute",
    bottom: 12,
    left: 12,
    right: 12,
    color: "#ddd",
    background: "#151515",
    padding: 12,
  },
} satisfies Record<string, import("react").CSSProperties>;
