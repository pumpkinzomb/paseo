import { retiredDelegatedTask as isRetiredDelegatedTask } from "@/components/sidebar/task-lifecycle";
import { useSessionStore } from "@/stores/session-store";
import { useShallow } from "zustand/shallow";
import { resolveFocusedChatTarget } from "@/composer/focused-chat-target";
import { useWorkspaceLayoutStore, collectAllTabs } from "@/stores/workspace-layout-store";
import { buildWorkspaceTabPersistenceKey } from "@/workspace-tabs/model";
import { TaskFinalizationStatus } from "@/components/sidebar/task-finalization-status";
import { useCallback, useMemo, useState } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { useFetchQuery } from "@/data/query";
import { usePaneContext } from "@/panels/pane-context";
import { useHostRuntimeClient, useHostRuntimeIsConnected } from "@/runtime/host-runtime";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { useAppActivelyVisible } from "@/hooks/use-app-visible";
import { PressHighlight } from "@/components/ui/press-highlight";
import {
  TreeChevron,
  WORKSPACE_TREE_ICON_SIZE,
  WORKSPACE_TREE_ICON_LABEL_GAP,
  treeRowPaddingLeft,
  workspaceTreeRowStyles,
} from "@/components/tree-primitives";
import { MaterialFileIcon } from "@/components/material-file-icon";
import {
  developmentReviewIdentityKey,
  type DevelopmentReviewIdentity,
} from "@/workspace/file-open";
import type { DevelopmentReviewScope } from "@getpaseo/protocol/messages";
import { useDevelopmentReviewSelection } from "./selection";
import { developmentScopeIdentity, useDevelopmentSelection } from "./pane";

function useTreeHost() {
  const { serverId, workspaceId } = usePaneContext();
  const client = useHostRuntimeClient(serverId);
  const connected = useHostRuntimeIsConnected(serverId);
  const active = useRetainedPanelActive();
  const visible = useAppActivelyVisible();
  const supported =
    client?.getLastServerInfoMessage()?.features?.developmentReviewConversationScope === true;
  return {
    serverId,
    workspaceId,
    client,
    enabled: [connected, active, visible, supported].every(Boolean),
  };
}
function TreeRow({
  label,
  detail,
  depth,
  expanded,
  selected,
  onPress,
  onFocus,
}: {
  label: string;
  detail?: string;
  depth: number;
  expanded?: boolean;
  selected?: boolean;
  onPress: () => void;
  onFocus: () => void;
}) {
  const style = useMemo(
    () => [
      workspaceTreeRowStyles.row,
      selected && workspaceTreeRowStyles.active,
      { paddingLeft: treeRowPaddingLeft(depth) },
    ],
    [depth, selected],
  );
  const accessibilityState = useMemo(() => ({ expanded, selected }), [expanded, selected]);
  return (
    <PressHighlight
      testID="file-explorer-row-development"
      accessibilityRole="button"
      accessibilityLabel={detail ? `${label}, ${detail}` : label}
      accessibilityState={accessibilityState}
      onPress={onPress}
      onFocus={onFocus}
      style={style}
    >
      {expanded === undefined ? (
        <MaterialFileIcon fileName={label} size={16} />
      ) : (
        <TreeChevron expanded={expanded} />
      )}
      <View style={styles.labels}>
        <Text style={workspaceTreeRowStyles.name}>{label}</Text>
        {detail && <Text style={styles.detail}>{detail}</Text>}
      </View>
    </PressHighlight>
  );
}
export function ConversationTreeGroup({
  path,
  expanded,
  onPress,
  onFocus,
}: {
  path: string;
  expanded: boolean;
  onPress: () => void;
  onFocus: () => void;
}) {
  const { t } = useTranslation();
  return (
    <TreeRow
      label={t("developmentReview.conversation")}
      detail={path}
      depth={0}
      expanded={expanded}
      onPress={onPress}
      onFocus={onFocus}
    />
  );
}
export function DevelopmentTreeGroups() {
  const { t } = useTranslation();
  const { serverId, workspaceId, client, enabled } = useTreeHost();
  const workspaceKey = buildWorkspaceTabPersistenceKey({ serverId, workspaceId });
  const conversationAgentId = useWorkspaceLayoutStore((state) => {
    const layout = workspaceKey ? state.layoutByWorkspace[workspaceKey] : undefined;
    const focused = resolveFocusedChatTarget({ serverId, layout });
    const target =
      layout && collectAllTabs(layout.root).find((tab) => tab.tabId === focused?.tabId)?.target;
    return target?.kind === "agent" ? target.agentId : undefined;
  });
  const query = useFetchQuery({
    queryKey: ["development-scopes", serverId, workspaceId, conversationAgentId],
    dataShape: "value",
    staleTimeMs: 0,
    queryFn: () =>
      client!.readDevelopmentReview({ workspaceId, conversationAgentId, operation: "list" }),
    enabled,
    refetchInterval: enabled ? 10000 : false,
    refetchIntervalInBackground: false,
  });
  const knownIds = useSessionStore(
    useShallow((state) => [...(state.sessions[serverId]?.workspaces.keys() ?? [])]),
  );
  const retiredIds = useSessionStore(
    useShallow((state) => {
      const ids = new Set<string>();
      for (const workspace of state.sessions[serverId]?.workspaces.values() ?? []) {
        if (isRetiredDelegatedTask(workspace, serverId, workspace.id, workspaceId))
          ids.add(workspace.id);
        for (const item of workspace.archivedSubSessions ?? [])
          if (
            isRetiredDelegatedTask(
              item,
              serverId,
              item.workspaceId,
              workspaceId,
              state.sessions[serverId]?.workspaces.get(item.workspaceId),
            )
          )
            ids.add(item.workspaceId);
      }
      return [...ids];
    }),
  );
  const groups = new Map<string, DevelopmentReviewScope[]>();
  for (const scope of query.data?.scopes ?? []) {
    if (
      retiredIds.includes(scope.workspaceId) ||
      (!knownIds.includes(scope.workspaceId) &&
        isRetiredDelegatedTask(scope, serverId, scope.workspaceId, workspaceId))
    )
      continue;
    const group = groups.get(scope.workspaceId) ?? [];
    group.push(scope);
    groups.set(scope.workspaceId, group);
  }
  return (
    <View>
      {query.error && <Text style={styles.detail}>{String(query.error)}</Text>}
      {[...groups].map(([id, scopes]) => (
        <DevelopmentWorkspaceGroup key={`${serverId}:${workspaceId}:${id}`} scopes={scopes} />
      ))}
      {query.isPending && <Text style={styles.detail}>{t("workspace.tabs.loading")}</Text>}
    </View>
  );
}
const ignoreFocus = () => {};
function DevelopmentWorkspaceGroup({ scopes }: { scopes: DevelopmentReviewScope[] }) {
  const [expanded, setExpanded] = useState(false);
  const toggle = useCallback(() => setExpanded((value) => !value), []);
  const live = scopes.find((scope) => !scope.evidenceId);
  const history = scopes.filter((scope) => scope.evidenceId);
  const representative = live ?? history[0];
  if (!representative) return null;
  return (
    <View>
      {live ? (
        <DevelopmentTreeGroup scope={live}>
          {history.length > 0 && <ReviewHistory scopes={history} />}
        </DevelopmentTreeGroup>
      ) : (
        <>
          <TreeRow
            label={representative.label}
            detail={representative.path}
            depth={0}
            expanded={expanded}
            onPress={toggle}
            onFocus={ignoreFocus}
          />
          {expanded && <ReviewHistory scopes={history} />}
        </>
      )}
    </View>
  );
}
function ReviewHistory({ scopes }: { scopes: DevelopmentReviewScope[] }) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const toggle = useCallback(() => setExpanded((value) => !value), []);
  return (
    <View>
      <TreeRow
        label={t("developmentReview.history")}
        detail={t("developmentReview.readonly")}
        depth={1}
        expanded={expanded}
        onPress={toggle}
        onFocus={ignoreFocus}
      />
      {expanded &&
        scopes.map((scope) => (
          <DevelopmentTreeGroup key={scope.evidenceId} scope={scope} depth={2} />
        ))}
    </View>
  );
}
function DevelopmentTreeGroup({
  scope,
  depth = 0,
  children,
}: {
  scope: DevelopmentReviewScope;
  depth?: number;
  children?: React.ReactNode;
}) {
  const { serverId, workspaceId } = usePaneContext();
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const identity = useMemo(
    () => developmentScopeIdentity(serverId, workspaceId, scope),
    [serverId, workspaceId, scope],
  );
  const selected = useDevelopmentSelection(serverId, workspaceId);
  const select = useDevelopmentReviewSelection((state) => state.select);
  const focus = useCallback(
    () => select(JSON.stringify([serverId, workspaceId]), identity),
    [select, serverId, workspaceId, identity],
  );
  const toggle = useCallback(() => {
    focus();
    setExpanded((value) => !value);
  }, [focus]);
  const detail = `${scope.path} · ${scope.branch ?? ""} · ${t(`developmentReview.${scope.status}`)} ${scope.headSha?.slice(0, 8) ?? ""}`;
  return (
    <View>
      <TreeRow
        label={scope.evidenceId ? (scope.headSha?.slice(0, 8) ?? scope.label) : scope.label}
        detail={detail}
        depth={depth}
        expanded={expanded}
        selected={developmentReviewIdentityKey(selected) === developmentReviewIdentityKey(identity)}
        onPress={toggle}
        onFocus={focus}
      />
      {!scope.evidenceId && (
        <View
          style={[
            styles.status,
            {
              paddingLeft:
                treeRowPaddingLeft(depth) +
                WORKSPACE_TREE_ICON_SIZE +
                WORKSPACE_TREE_ICON_LABEL_GAP,
            },
          ]}
        >
          <TaskFinalizationStatus workspace={scope} />
        </View>
      )}
      {expanded && (
        <>
          {children}
          <ReviewDirectory selected={identity} path="" depth={depth + 1} />
        </>
      )}
    </View>
  );
}
function ReviewDirectory({
  selected,
  path,
  depth,
}: {
  selected: DevelopmentReviewIdentity;
  path: string;
  depth: number;
}) {
  const { serverId, workspaceId, client, enabled } = useTreeHost();
  const query = useFetchQuery({
    queryKey: ["development-tree", serverId, workspaceId, selected, path],
    dataShape: "value",
    staleTimeMs: 0,
    queryFn: () =>
      client!.readDevelopmentReview({
        workspaceId,
        scopeWorkspaceId: selected.workspaceId,
        scopeToken: selected.scopeToken,
        evidenceId: selected.evidenceId,
        operation: "files",
        path,
      }),
    enabled,
    refetchInterval: !selected.evidenceId && enabled ? 5000 : false,
    refetchIntervalInBackground: false,
  });
  return (
    <View>
      {query.error && <Text style={styles.detail}>{String(query.error)}</Text>}
      {query.data?.entries?.map((entry) => (
        <ReviewEntry key={entry.path} selected={selected} entry={entry} depth={depth} />
      ))}
    </View>
  );
}
function ReviewEntry({
  selected,
  entry,
  depth,
}: {
  selected: DevelopmentReviewIdentity;
  entry: { path: string; name: string; kind: "file" | "directory" };
  depth: number;
}) {
  const { serverId, workspaceId, openPreferredTarget } = usePaneContext();
  const [expanded, setExpanded] = useState(false);
  const select = useDevelopmentReviewSelection((state) => state.select);
  const focus = useCallback(
    () => select(JSON.stringify([serverId, workspaceId]), selected),
    [select, serverId, workspaceId, selected],
  );
  const press = useCallback(() => {
    focus();
    if (entry.kind === "directory") setExpanded((value) => !value);
    else
      openPreferredTarget(
        { kind: "file", path: entry.path, developmentReview: selected },
        "explorerFiles",
      );
  }, [focus, entry, openPreferredTarget, selected]);
  return (
    <View>
      <TreeRow
        label={entry.name}
        depth={depth}
        expanded={entry.kind === "directory" ? expanded : undefined}
        onPress={press}
        onFocus={focus}
      />
      {expanded && <ReviewDirectory selected={selected} path={entry.path} depth={depth + 1} />}
    </View>
  );
}
const styles = StyleSheet.create((theme) => ({
  status: { paddingRight: theme.spacing[2], paddingBottom: theme.spacing[1.5] },
  labels: { flex: 1, marginLeft: theme.spacing[2] },
  detail: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
}));
