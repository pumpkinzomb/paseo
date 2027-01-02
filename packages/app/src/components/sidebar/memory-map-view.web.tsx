import { useState, useMemo, useRef, useCallback, useEffect } from "react";
import { Text, View, ScrollView } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import type { Theme } from "@/styles/theme";
import type { OwnerMemorySnapshot } from "@getpaseo/protocol/messages";
import { AdaptiveModalSheet } from "@/components/adaptive-modal-sheet";
import { Button } from "@/components/ui/button";
import { buildMemoryMap } from "./memory-map";
import type { Ink, mountNetwork } from "./memory-network.web";
type Entry = OwnerMemorySnapshot["entries"][number];
interface Props {
  snapshot: OwnerMemorySnapshot;
  edit: (entry: Entry) => void;
  busy: boolean;
  editing: boolean;
}
type Point = ReturnType<typeof buildMemoryMap>["nodes"][number];
const palette = ({ colors: c }: Theme) => ({
  accent: c.promptAccent,
  fg: c.foreground,
  bg: c.surface0,
  muted: c.foregroundMuted,
  warning: c.statusWarning,
});
const Network = withUnistyles(GraphPanel);
export function MemoryMap(props: Props) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const show = useCallback(() => setOpen(true), []);
  const close = useCallback(() => setOpen(false), []);
  const header = useMemo(
    () => ({ title: t("leadIdentity.history.map") + " · " + props.snapshot.entries.length }),
    [t, props.snapshot],
  );
  if (!props.snapshot.enabled || !props.snapshot.entries.length || props.editing) return null;
  return (
    <>
      <Button testID="memory-map-toggle" variant="outline" onPress={show}>
        {header.title}
      </Button>
      {open && (
        <AdaptiveModalSheet
          visible
          header={header}
          onClose={close}
          desktopMaxWidth={1100}
          scrollable={false}
          desktopHeight="82%"
          testID="memory-network"
        >
          <Network {...props} close={close} uniProps={palette} />
        </AdaptiveModalSheet>
      )}
    </>
  );
}
const canvasStyle = {
  position: "absolute",
  inset: "42px 0 0",
  overflow: "hidden",
  touchAction: "none",
} as const;
function GraphPanel({
  snapshot,
  edit,
  busy,
  close,
  accent,
  fg,
  bg,
  muted,
  warning,
}: Props & { close: () => void } & Partial<Ink>) {
  const { t } = useTranslation();
  const host = useRef<HTMLDivElement>(null);
  const graph = useRef<ReturnType<typeof mountNetwork> | null>(null);
  const [selection, pick] = useState<Point>();
  const [error, fail] = useState(false);
  const [retry, setRetry] = useState(0);
  const data = useMemo(
    () => buildMemoryMap(snapshot.entries, snapshot.context?.insights, false),
    [snapshot],
  );
  const selected = selection && data.nodes.find((n) => n.note.key === selection.note.key);
  useEffect(() => {
    let live = true;
    void import("./memory-network.web")
      .then(({ mountNetwork }) => {
        if (!live || !host.current) return;
        graph.current = mountNetwork(
          host.current,
          data,
          { accent: accent!, fg: fg!, bg: bg!, muted: muted!, warning: warning! },
          pick,
        );
        return graph.current;
      })
      .catch((cause: unknown) => {
        if (!live) return;
        console.warn("Memory graph initialization failed", cause);
        host.current?.replaceChildren();
        fail(true);
      });
    return () => {
      live = false;
      graph.current?.destroy();
      graph.current = null;
    };
  }, [data, accent, bg, fg, muted, warning, retry]);
  const reload = useCallback(() => {
    fail(false);
    setRetry((n) => n + 1);
  }, []);
  const overview = useCallback(() => {
    graph.current?.choose();
    graph.current?.fit();
  }, []);
  const zoomIn = useCallback(() => graph.current?.zoom(1.4), []);
  const zoomOut = useCallback(() => graph.current?.zoom(1 / 1.4), []);
  const select = (n: Point) => () => graph.current?.choose(n, true);
  const modify = useCallback(() => {
    if (selected) {
      close();
      edit(selected.note);
    }
  }, [selected, close, edit]);
  const broken = data.nodes.filter((n) => n.missing.length).length;
  const neighbors = data.links.filter(
    (l) => selected && (l.source === selected || l.target === selected),
  );
  const keys = useCallback(
    (event: React.KeyboardEvent) => {
      if (event.key === "+" || event.key === "=") zoomIn();
      else if (event.key === "-") zoomOut();
      else if (event.key === "0") overview();
      else return;
      event.preventDefault();
    },
    [zoomIn, zoomOut, overview],
  );
  return (
    <View style={styles.wrap}>
      <View style={styles.surface}>
        <div
          ref={host}
          tabIndex={0}
          role="group"
          aria-label={t("leadIdentity.history.map")}
          style={canvasStyle}
          data-testid="memory-canvas"
          onKeyDown={keys}
        />
        {error ? (
          <View style={styles.failure}>
            <Button onPress={reload}>{t("leadIdentity.retry")}</Button>
          </View>
        ) : (
          <View style={styles.tools}>
            <Button size="sm" variant="ghost" onPress={overview}>
              {t("leadIdentity.history.overview")}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              accessibilityLabel={t("leadIdentity.history.zoomOut")}
              onPress={zoomOut}
            >
              −
            </Button>
            <Button
              size="sm"
              variant="ghost"
              accessibilityLabel={t("leadIdentity.history.zoomIn")}
              onPress={zoomIn}
            >
              +
            </Button>
          </View>
        )}
      </View>
      <View style={styles.legend}>
        <Text style={styles.detail}>
          ━ {t("leadIdentity.history.explicit")} {data.links.filter((l) => l.explicit).length}
        </Text>
        <Text style={styles.detail}>
          ┄ {t("leadIdentity.history.suggested")} {data.links.filter((l) => !l.explicit).length}
        </Text>
        <Text style={styles.detail}>
          ○ {t("leadIdentity.history.isolated")} {data.nodes.filter((n) => !n.degree).length}
        </Text>
        {broken > 0 && (
          <Text style={styles.warning}>
            ● {t("leadIdentity.history.missing")} {broken}
          </Text>
        )}
      </View>
      <ScrollView horizontal style={styles.strip} contentContainerStyle={styles.row}>
        {data.nodes.map((n, i) => (
          <Button
            testID={"memory-point-" + i}
            key={n.note.key}
            variant={selected === n ? "outline" : "ghost"}
            size="sm"
            onPress={select(n)}
          >
            {n.note.key}
          </Button>
        ))}
      </ScrollView>
      {selected && (
        <ScrollView style={styles.panel} contentContainerStyle={styles.content}>
          <View style={styles.title}>
            <Text style={styles.heading}>{selected.note.key}</Text>
            <Button
              testID="memory-map-edit"
              variant="outline"
              size="sm"
              onPress={modify}
              disabled={busy}
            >
              {t("leadIdentity.memory.edit")}
            </Button>
          </View>
          <Text selectable style={styles.body}>
            {selected.note.text.replace(
              /\[\[([^[\]#|\n]+)(?:#[^[\]|\n]*)?(?:\|([^[\]\n]*))?\]\]/gu,
              (_, name, alias) => alias || name,
            )}
          </Text>
          {selected.missing.length > 0 && (
            <Text style={styles.warning}>
              {t("leadIdentity.history.missing")} · {selected.missing.join(" · ")}
            </Text>
          )}
          <View style={styles.links}>
            {neighbors.map((l) => {
              const n = l.source === selected ? l.target : l.source;
              return (
                <Button key={n.note.key} variant="ghost" size="sm" onPress={select(n)}>
                  {(l.explicit ? "━ " : "┄ ") + n.note.key}
                </Button>
              );
            })}
          </View>
        </ScrollView>
      )}
    </View>
  );
}
const styles = StyleSheet.create((theme) => ({
  wrap: { flex: 1, minHeight: 0, backgroundColor: theme.colors.surface0 },
  surface: { flex: 1, minHeight: 0, overflow: "hidden" },
  failure: { flex: 1, alignItems: "center", justifyContent: "center" },
  tools: {
    position: "absolute",
    right: theme.spacing[3],
    top: theme.spacing[3],
    flexDirection: "row",
    backgroundColor: theme.colors.surface1,
    borderRadius: theme.borderRadius.lg,
    borderWidth: 1,
    borderColor: theme.colors.border,
  },
  legend: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: theme.spacing[3],
    paddingHorizontal: theme.spacing[4],
    paddingVertical: theme.spacing[2],
  },
  detail: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  strip: { flexGrow: 0, maxHeight: 52, borderTopWidth: 1, borderColor: theme.colors.border },
  row: { alignItems: "center", padding: theme.spacing[2] },
  panel: {
    position: "absolute",
    bottom: 98,
    left: theme.spacing[3],
    width: "90%",
    maxWidth: 340,
    maxHeight: "32%",
    borderRadius: theme.borderRadius.lg,
    backgroundColor: theme.colors.surface1,
    borderWidth: 1,
    borderColor: theme.colors.border,
  },
  content: { gap: theme.spacing[2], padding: theme.spacing[3] },
  links: { flexDirection: "row", flexWrap: "wrap" },
  title: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  heading: {
    flex: 1,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.foreground,
  },
  warning: { fontSize: theme.fontSize.sm, color: theme.colors.statusWarning },
  body: { fontSize: theme.fontSize.base, color: theme.colors.foreground },
}));
