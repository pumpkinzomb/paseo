import { useCallback, useEffect, useRef, useState } from "react";
import { ScrollView, Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet } from "react-native-unistyles";
import { isWeb } from "@/constants/platform";
import { Button } from "@/components/ui/button";
import { streamDownload, type ReadRange } from "@/stores/download-stream";
import { formatFileSize } from "@/utils/format-file-size";
import type { PluginFile } from "@getpaseo/plugin/client";

const formats = new Map([
  ["mp4", "video/mp4"],
  ["m4v", "video/mp4"],
  ["webm", "video/webm"],
  ["mov", "video/quicktime"],
  ["mp3", "audio/mpeg"],
  ["m4a", "audio/mp4"],
  ["wav", "audio/wav"],
  ["ogg", "audio/ogg"],
  ["flac", "audio/flac"],
]);
const pageSize = 512;
function hexPage(bytes: Uint8Array, offset: number) {
  const rows = [];
  for (let i = 0; i < bytes.length; i += 16) {
    const line = Array.from(bytes.subarray(i, i + 16));
    const hex = line
      .map((n) => n.toString(16).padStart(2, "0"))
      .join(" ")
      .padEnd(47);
    const ascii = line.map((n) => (n >= 32 && n <= 126 ? String.fromCharCode(n) : ".")).join("");
    rows.push((offset + i).toString(16).padStart(8, "0") + "  " + hex + "  " + ascii);
  }
  return rows.join("\n");
}

export function BinaryPreview({
  file,
  active,
  readRange,
  download,
}: {
  file: Pick<PluginFile, "name" | "extension" | "size" | "readBytes">;
  active: boolean;
  readRange: ReadRange;
  download: () => void;
}) {
  const { t } = useTranslation();
  const [page, setPage] = useState(0);
  const [attempt, setAttempt] = useState(0);
  const [source, setSource] = useState("");
  const [hex, setHex] = useState("");
  const [failed, setFailed] = useState(false);
  const [progress, setProgress] = useState(0);
  const player = useRef<HTMLMediaElement | null>(null);
  const mime = isWeb ? formats.get(file.extension) : undefined;
  const size = file.size;
  const offset = page * pageSize;
  const tooLarge = !!mime && size > 512 * 1024 * 1024;
  useEffect(() => {
    if (!active) player.current?.pause();
  }, [active]);
  useEffect(() => {
    if (!active || tooLarge || source || !size) return;
    let cancelled = false;
    async function load() {
      const parts: Blob[] = [];
      if (!mime) {
        const length = Math.min(pageSize, size - offset);
        const { bytes } = await readRange(file.name, { offset, length, total: size });
        if (!cancelled) setHex(hexPage(bytes, offset));
        return;
      }
      if (size <= 4 * 1024 * 1024) {
        const bytes = await file.readBytes();
        if (cancelled) return;
        parts.push(new Blob([new Uint8Array(bytes)]));
      } else {
        await streamDownload(
          {
            async write(_, bytes) {
              if (cancelled) throw Error("Cancelled");
              parts.push(new Blob([new Uint8Array(bytes)]));
            },
            async close(commit) {
              if (!commit) parts.length = 0;
            },
          },
          readRange,
          file.name,
          size,
          (n) => {
            if (!cancelled) setProgress(Math.floor((100 * n) / size));
          },
        );
      }
      if (!cancelled) setSource(URL.createObjectURL(new Blob(parts, { type: mime })));
    }
    void load().catch(() => {
      if (!cancelled) setFailed(true);
    });
    return () => {
      cancelled = true;
    };
  }, [active, attempt, file, mime, offset, readRange, size, source, tooLarge]);
  useEffect(
    () => () => {
      if (source) URL.revokeObjectURL(source);
    },
    [source],
  );
  const retry = useCallback(() => {
    setFailed(false);
    setSource("");
    setProgress(0);
    setAttempt((n) => n + 1);
  }, []);
  const previous = useCallback(() => {
    setHex("");
    setPage((n) => n - 1);
  }, []);
  const next = useCallback(() => {
    setHex("");
    setPage((n) => n + 1);
  }, []);
  function body() {
    if (tooLarge || !size)
      return (
        <Text style={styles.info}>{tooLarge ? t("panels.file.tooLargeToDisplay") : "0 B"}</Text>
      );
    if (failed)
      return (
        <>
          <Text style={styles.info}>{t("panels.file.binaryPreviewUnavailable")}</Text>
          <Button variant="outline" onPress={retry}>
            {t("common.actions.retry")}
          </Button>
        </>
      );
    if (!mime)
      return (
        <>
          <ScrollView horizontal>
            <ScrollView>
              <Text selectable style={styles.hex}>
                {hex}
              </Text>
            </ScrollView>
          </ScrollView>
          <View style={styles.bar}>
            <Button variant="outline" disabled={!page} onPress={previous}>
              ‹
            </Button>
            <Text style={styles.info}>
              {page + 1} / {Math.ceil(size / pageSize)}
            </Text>
            <Button variant="outline" disabled={offset + pageSize >= size} onPress={next}>
              ›
            </Button>
          </View>
        </>
      );
    if (!source) return <Text style={styles.info}>{progress}%</Text>;
    const props = {
      controls: true,
      src: source,
      preload: "metadata",
      onError: () => setFailed(true),
      "aria-label": file.name,
      ref: (element: HTMLMediaElement | null) => {
        player.current = element;
      },
    };
    if (mime.startsWith("audio/")) return <audio {...props} style={audioStyle} />;
    return <video {...props} playsInline style={videoStyle} />;
  }
  return (
    <View style={styles.container}>
      <View style={styles.body}>{body()}</View>
      <View style={styles.bar}>
        <Text style={styles.info}>
          {file.extension.toUpperCase()} · {formatFileSize(size)}
        </Text>
        <Button variant="outline" onPress={download}>
          {t("workspace.fileActions.download")}
        </Button>
      </View>
    </View>
  );
}
const styles = StyleSheet.create((theme) => ({
  container: { flex: 1, minHeight: 0, padding: theme.spacing[3] },
  body: {
    flex: 1,
    minHeight: 0,
    alignItems: "center",
    justifyContent: "center",
    gap: theme.spacing[2],
  },
  bar: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[3],
    paddingTop: theme.spacing[2],
  },
  info: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  hex: {
    color: theme.colors.foreground,
    fontFamily: theme.fontFamily.mono,
    fontSize: 12,
    lineHeight: 19,
  },
}));

const audioStyle = { width: "100%", maxWidth: 560 } as const;

const videoStyle = { width: "100%", height: "100%", objectFit: "contain" } as const;
