import { useMemo } from "react";
import { ScrollView, Text } from "react-native";
import { Parser } from "htmlparser2";

// GPUI has no WebView. Render inert document text, retaining paragraph and table boundaries.
export function officePlainText(html: string) {
  const chunks: string[] = [];
  let hidden = 0;
  const ignored = new Set(["head", "style", "script", "template"]);
  const parser = new Parser({
    onopentag(tag) {
      if (ignored.has(tag)) hidden++;
      if (!hidden && tag === "br") chunks.push("\n");
    },
    ontext(text) {
      if (!hidden) chunks.push(text);
    },
    onclosetag(tag) {
      if (ignored.has(tag)) hidden = Math.max(0, hidden - 1);
      if (hidden) return;
      if (tag === "td" || tag === "th") chunks.push("\t");
      if (/^(p|div|li|h[1-6]|tr)$/.test(tag)) chunks.push("\n");
    },
  });
  parser.end(html);
  return chunks.join("").trim();
}
export function OfficeFrame({ html, zoom = 1 }: { html: string; zoom?: number }) {
  const text = useMemo(() => officePlainText(html), [html]);
  const style = useMemo(() => ({ fontSize: 15 * zoom }), [zoom]);
  return (
    <ScrollView testID="office-file-frame">
      <Text selectable style={style}>
        {text}
      </Text>
    </ScrollView>
  );
}
