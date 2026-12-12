import { useCallback, useRef, useState } from "react";
import {
  Text,
  View,
  type NativeSyntheticEvent,
  type TextInputSelectionChangeEventData,
} from "react-native";
import { EnrichedMarkdownText } from "react-native-enriched-markdown";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { FormTextInput, type FormTextInputProps } from "@/components/ui/form-field";
import type { EditingTextInputHandle } from "@/components/ui/text-input";
import { createMarkdownStyles } from "@/components/markdown/styles";

import type { Theme } from "@/styles/theme";

const ProfileEnrichedText = withUnistyles(EnrichedMarkdownText);
const profileMarkdownStyle = (theme: Theme) =>
  createMarkdownStyles(theme, { compact: true, blockGap: 8 });
const ignoreLink = () => {};

type Selection = { start: number; end: number };
const formats = [
  ["bold", "B", "**"],
  ["italic", "I", "*"],
  ["heading1", "H1", "# "],
  ["heading2", "H2", "## "],
  ["heading3", "H3", "### "],
  ["bullet", "•", "- "],
  ["ordered", "1.", "1. "],
] as const;
type Format = (typeof formats)[number][0];

export function formatProfileMarkdown(text: string, selection: Selection, token: string) {
  const { start, end } = selection;
  if (token === "*" || token === "**") {
    return {
      text: text.slice(0, start) + token + text.slice(start, end) + token + text.slice(end),
      selection: { start: start + token.length, end: end + token.length },
    };
  }
  const lineStart = start === 0 ? 0 : text.lastIndexOf("\n", start - 1) + 1;
  const tail = text.indexOf("\n", end);
  const lineEnd = tail === -1 ? text.length : tail;
  const output = text
    .slice(lineStart, lineEnd)
    .split("\n")
    .map(
      (line, i) =>
        (token === "1. " ? i + 1 + ". " : token) +
        line.replace(/^(?:#{1,6} +|[-*+] +|\d+\. +)/, ""),
    )
    .join("\n");
  return {
    text: text.slice(0, lineStart) + output + text.slice(lineEnd),
    selection: { start: lineStart + output.length, end: lineStart + output.length },
  };
}

export function ProfileMarkdownText({ text }: { text: string }) {
  // Settings must not fetch remote images merely because someone views a profile.
  if (/!\[|<\s*(?:img|picture|video|iframe|source|object)\b/i.test(text)) {
    return (
      <Text selectable style={styles.plain}>
        {text}
      </Text>
    );
  }
  return (
    <ProfileEnrichedText
      markdown={text}
      uniProps={profileMarkdownStyle}
      flavor="github"
      selectable
      onLinkPress={ignoreLink}
      enableTaskListItemToggle={false}
      enableLinkPreview={false}
      enableBlockContextMenu={false}
    />
  );
}

export function ProfileMarkdownEditor({
  text,
  onChangeText,
  maxLength,
  compactTools = false,
  resetKey,
  testID,
  editable = true,
  ...props
}: Omit<FormTextInputProps, "initialValue" | "onChangeText"> & {
  text: string;
  compactTools?: boolean;
  onChangeText(value: string): void;
}) {
  const { t } = useTranslation();
  const ref = useRef<EditingTextInputHandle>(null);
  const [preview, setPreview] = useState(false);
  const selected = useRef<Selection | undefined>(undefined);
  const track = useCallback((event: NativeSyntheticEvent<TextInputSelectionChangeEventData>) => {
    selected.current = event.nativeEvent.selection;
  }, []);
  const togglePreview = useCallback(() => {
    setPreview((value) => !value);
  }, []);
  const insert = useCallback(
    (format: Format) => {
      const input = ref.current;
      const token = formats.find(([key]) => key === format)?.[2];
      if (!input || !token || !editable) return;
      const raw = input.getText();
      const selection = selected.current ?? { start: raw.length, end: raw.length };
      const next = formatProfileMarkdown(raw, selection, token);
      if (maxLength && next.text.length > maxLength) return;
      input.replaceText(next.text, next.selection);
      onChangeText(next.text);
      selected.current = next.selection;
      input.focus();
    },
    [editable, maxLength, onChangeText],
  );
  return (
    <View style={styles.editor}>
      <View style={styles.toolbar} testID={testID ? testID + "-toolbar" : undefined}>
        {(compactTools
          ? formats.filter(([key]) => key === "bold" || key === "italic" || key === "bullet")
          : formats
        ).map(([format, label]) => (
          <FormatButton
            key={format}
            format={format}
            label={label}
            onSelect={insert}
            disabled={preview || !editable}
          />
        ))}
        <Button
          size="sm"
          variant="outline"
          onPress={togglePreview}
          testID={testID ? testID + "-preview-toggle" : undefined}
        >
          {t(preview ? "avatar.markdownSource" : "avatar.markdownPreview")}
        </Button>
      </View>
      {preview ? (
        <View style={styles.preview} testID={testID ? testID + "-preview" : undefined}>
          {text.trim() ? (
            <ProfileMarkdownText text={text} />
          ) : (
            <Text style={styles.plain}>{t("avatar.markdownEmpty")}</Text>
          )}
        </View>
      ) : (
        <FormTextInput
          {...props}
          ref={ref}
          testID={testID}
          multiline
          editable={editable}
          initialValue={text}
          resetKey={resetKey}
          onChangeText={onChangeText}
          onSelectionChange={track}
          maxLength={maxLength}
        />
      )}
    </View>
  );
}

function FormatButton({
  format,
  label,
  onSelect,
  disabled,
}: {
  format: Format;
  label: string;
  onSelect(format: Format): void;
  disabled: boolean;
}) {
  const { t } = useTranslation();
  const apply = useCallback(() => onSelect(format), [format, onSelect]);
  return (
    <Button
      size="sm"
      variant="outline"
      onPress={apply}
      disabled={disabled}
      testID={"profile-md-" + format}
      accessibilityLabel={t("avatar.markdown_" + format)}
    >
      {label}
    </Button>
  );
}

const styles = StyleSheet.create((theme) => ({
  editor: { gap: 8 },
  toolbar: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 4 },
  preview: {
    minHeight: 88,
    padding: 12,
    borderRadius: 10,
    backgroundColor: theme.colors.surfaceWorkspace,
  },
  plain: { color: theme.colors.foreground, fontSize: theme.fontSize.base },
}));
