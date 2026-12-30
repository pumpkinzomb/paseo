import { useCallback, useMemo, useState } from "react";
import { View, type LayoutChangeEvent, Text, PanResponder } from "react-native";
import Svg, { Line } from "react-native-svg";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import type { OwnerMemorySnapshot } from "@getpaseo/protocol/messages";
import { Button } from "@/components/ui/button";
import { buildMemoryMap, projectMemoryMap } from "./memory-map";

import { PressHighlight } from "@/components/ui/press-highlight";
import type { Theme } from "@/styles/theme";
const EdgeLine = withUnistyles(Line);
const highlight = (theme: Theme) => ({ stroke: theme.colors.accent });
const subtle = (theme: Theme) => ({ stroke: theme.colors.foregroundMuted });
interface Props {
  snapshot: OwnerMemorySnapshot;
  edit: (entry: OwnerMemorySnapshot["entries"][number]) => void;
  busy: boolean;
  editing: boolean;
}
export function MemoryMap(props: Props) {
  const [open, setOpen] = useState(false);
  const { t } = useTranslation();
  const toggle = useCallback(() => setOpen((x) => !x), []);
  const state = useMemo(() => ({ expanded: open }), [open]);
  if (!props.snapshot.enabled || !props.snapshot.entries.length) return null;
  return (
    <View style={styles.shell}>
      <PressHighlight
        accessibilityRole="button"
        accessibilityState={state}
        testID="memory-map-toggle"
        onPress={toggle}
        style={styles.title}
      >
        <Text style={styles.name}>
          {t("leadIdentity.history.map")} · {props.snapshot.entries.length}
        </Text>
        <Text style={styles.muted}>{open ? "−" : "+"}</Text>
      </PressHighlight>
      {open && <Network {...props} />}
    </View>
  );
}
const chosen = { selected: true },
  unselected = { selected: false };
const height = 330;
const origin = { x: 0, y: 0 };
function Network({ snapshot, edit, busy, editing }: Props) {
  const { t } = useTranslation();
  const [focus, setFocus] = useState<string>();
  const [width, setWidth] = useState(320);
  const [zoom, setZoom] = useState(1);
  const [offset, setOffset] = useState(origin);
  const [drag, setDrag] = useState(origin);
  const pan = useMemo(
    () =>
      PanResponder.create({
        onMoveShouldSetPanResponder: (_, g) => Math.abs(g.dx) + Math.abs(g.dy) > 6,
        onPanResponderMove: (_, g) => setDrag({ x: g.dx, y: g.dy }),
        onPanResponderTerminate: () => setDrag(origin),
        onPanResponderRelease: (_, g) => {
          const x = g.dx,
            y = g.dy;
          setOffset((last) => ({ x: last.x + x, y: last.y + y }));
          setDrag(origin);
        },
      }),
    [],
  );
  const graph = useMemo(
    () => buildMemoryMap(snapshot.entries, snapshot.context?.insights),
    [snapshot],
  );
  const { points, neighbors, selected } = useMemo(
    () => projectMemoryMap(graph, width, height, zoom, focus),
    [graph, width, zoom, focus],
  );
  const byNode = new Map(points.map((p) => [p.node, p]));
  const choose = useCallback((key?: string) => {
    setFocus(key);
    setOffset(origin);
    if (!key) setZoom(1);
  }, []);
  const reset = useCallback(() => choose(), [choose]);
  const zoomOut = useCallback(() => setZoom((z) => Math.max(1, z / 1.5)), []);
  const zoomIn = useCallback(() => setZoom((z) => Math.min(6, z * 1.5)), []);
  const resize = useCallback((e: LayoutChangeEvent) => setWidth(e.nativeEvent.layout.width), []);
  const select = (key: string) => () => choose(key);
  const editSelected = useCallback(() => {
    if (selected) edit(selected.note);
  }, [selected, edit]);
  const panStyle = useMemo(
    () => ({ transform: [{ translateX: offset.x + drag.x }, { translateY: offset.y + drag.y }] }),
    [offset, drag],
  );
  const faded = selected ? 0.16 : 0.57;
  return (
    <>
      <View style={styles.tools}>
        <Button size="sm" variant="ghost" onPress={reset}>
          {t("leadIdentity.history.overview")}
        </Button>
        <View style={styles.tools}>
          <PressHighlight
            accessibilityRole="button"
            accessibilityLabel={t("leadIdentity.history.zoomOut")}
            style={styles.control}
            onPress={zoomOut}
          >
            <Text style={styles.name}>−</Text>
          </PressHighlight>
          <Text style={styles.muted}>{Math.round(zoom * 100)}%</Text>
          <PressHighlight
            accessibilityRole="button"
            accessibilityLabel={t("leadIdentity.history.zoomIn")}
            style={styles.control}
            onPress={zoomIn}
          >
            <Text style={styles.name}>+</Text>
          </PressHighlight>
        </View>
      </View>
      <View style={styles.canvas} onLayout={resize} {...pan.panHandlers}>
        <View style={panStyle}>
          <Svg width={width} height={height} pointerEvents="none">
            {graph.links.map(({ source, target, explicit }) => {
              const a = byNode.get(source)!,
                b = byNode.get(target)!;
              const active = source === selected || target === selected;
              return (
                <EdgeLine
                  key={JSON.stringify([source.note.key, target.note.key])}
                  x1={a.x}
                  y1={a.y}
                  x2={b.x}
                  y2={b.y}
                  uniProps={active || explicit ? highlight : subtle}
                  strokeWidth={active ? 2 : 1.25}
                  opacity={active ? 0.95 : faded}
                  strokeDasharray={explicit ? undefined : "4 4"}
                />
              );
            })}
          </Svg>
          {points.map(({ node, x, y, active, label }, i) => {
            const nodeState = node === selected ? chosen : unselected;
            const size = 12 + Math.min(node.degree, 6) * 1.5;
            return (
              <PressHighlight
                key={node.note.key}
                testID={"memory-point-" + i}
                accessibilityLabel={node.note.key}
                accessibilityRole="button"
                accessibilityState={nodeState}
                onPress={select(node.note.key)}
                style={[
                  styles.point,
                  {
                    left: x - 16,
                    top: y - 16,
                    opacity: selected && !active ? 0.46 : 1,
                    zIndex: node === selected ? 2 : 1,
                  },
                ]}
              >
                <View
                  style={[
                    styles.dot,
                    {
                      width: size,
                      height: size,
                    },
                    node.degree > 0 && styles.linked,
                    active && styles.active,
                    node.missing.length > 0 && styles.missing,
                    node === selected && styles.selected,
                  ]}
                />
                {label && (
                  <Text numberOfLines={1} style={styles.caption}>
                    {node.note.key}
                  </Text>
                )}
              </PressHighlight>
            );
          })}
        </View>
      </View>
      <View style={styles.legend}>
        <Text style={styles.muted}>
          ━ {t("leadIdentity.history.explicit")} {graph.links.filter((l) => l.explicit).length}
        </Text>
        <Text style={styles.muted}>
          ┄ {t("leadIdentity.history.suggested")} {graph.links.filter((l) => !l.explicit).length}
        </Text>
        <Text style={styles.muted}>
          ○ {t("leadIdentity.history.isolated")} {graph.nodes.filter((n) => !n.degree).length}
        </Text>
      </View>
      {selected && (
        <View style={styles.detail}>
          <View style={styles.tools}>
            <Text style={[styles.name, { flex: 1 }]}>{selected.note.key}</Text>
            <Button
              testID="memory-map-edit"
              size="sm"
              variant="outline"
              disabled={busy || editing}
              onPress={editSelected}
            >
              {t("leadIdentity.memory.edit")}
            </Button>
          </View>
          <Text selectable style={styles.body}>
            {selected.note.text}
          </Text>
          {selected.missing.length > 0 && (
            <Text style={styles.muted}>
              {t("leadIdentity.history.missing")} · {selected.missing.join(" · ")}
            </Text>
          )}
          {neighbors.size === 0 && (
            <Text style={styles.muted}>{t("leadIdentity.history.isolated")}</Text>
          )}
          {Array.from(neighbors, (n) => (
            <PressHighlight
              accessibilityRole="button"
              key={n.note.key}
              style={styles.link}
              onPress={select(n.note.key)}
            >
              <Text style={styles.body}>
                {graph.links.some(
                  (l) =>
                    l.explicit &&
                    ((l.source === selected && l.target === n) ||
                      (l.target === selected && l.source === n)),
                )
                  ? "━"
                  : "┄"}{" "}
                {n.note.key}
              </Text>
            </PressHighlight>
          ))}
        </View>
      )}
    </>
  );
}
const styles = StyleSheet.create((theme) => ({
  shell: {
    backgroundColor: theme.colors.surface1,
    borderRadius: theme.borderRadius.lg,
    overflow: "hidden",
  },
  title: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    padding: 12,
  },
  tools: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "center",
    paddingHorizontal: 4,
  },
  control: { width: 36, height: 36, alignItems: "center", justifyContent: "center" },
  name: { fontWeight: "600", fontSize: theme.fontSize.base, color: theme.colors.foreground },
  muted: { fontSize: theme.fontSize.sm, color: theme.colors.foregroundMuted },
  canvas: { height, overflow: "hidden", backgroundColor: theme.colors.surface2 },
  point: {
    position: "absolute",
    width: 32,
    height: 32,
    alignItems: "center",
    justifyContent: "center",
  },
  active: { backgroundColor: theme.colors.accent },
  linked: { backgroundColor: theme.colors.foregroundMuted },
  missing: { borderColor: "#d59849" },
  selected: { borderColor: theme.colors.foreground },
  dot: {
    backgroundColor: theme.colors.surface1,
    borderColor: theme.colors.foregroundMuted,
    borderRadius: 16,
    borderWidth: 1.5,
  },
  caption: {
    position: "absolute",
    top: 28,
    left: -24,
    width: 80,
    textAlign: "center",
    fontSize: 11,
    color: theme.colors.foreground,
  },
  legend: { flexDirection: "row", flexWrap: "wrap", gap: 10, padding: 12 },
  detail: { gap: 6, padding: 12, borderTopWidth: 1, borderColor: theme.colors.border },
  body: { color: theme.colors.foreground, fontSize: theme.fontSize.base },
  link: { paddingVertical: 8 },
}));
