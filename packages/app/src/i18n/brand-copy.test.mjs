import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const languages = ["ar", "en", "es", "fr", "ja", "ko", "pt-BR", "ru", "zh-CN"];
const read = (relative) => readFile(new URL(relative, import.meta.url), "utf8");

test("merged-PR archive copy is localized and branded across supported locales", async () => {
  for (const language of languages) {
    const source = await read(`./resources/${language}.ts`);
    assert.match(source, /archiveAfterMergeTitle: "[^"]+"/, language);
    assert.match(source, /archiveAfterMergeHint: "[^"]*Neko Agent[^"]*"/, language);
    assert.match(source, /archiveUpdateFailed: "[^"]+"/, language);
  }
  const ko = await read("./resources/ko.ts");
  assert.match(ko, /archiveAfterMergeTitle: "PR 병합 후 워크스페이스 보관"/);
  assert.match(ko, /archiveAfterMergeHint: "[^"]*변경 사항이 없는 Neko Agent 워크스페이스/);
});

test("the host card uses localized visible text and accessible switch text", async () => {
  const source = await read("../screens/settings/host-page.tsx");
  assert.match(source, /t\("settings\.host\.workspaces\.archiveAfterMergeHint"\)/);
  assert.match(source, /accessibilityLabel=\{t\("settings\.host\.workspaces\.archiveAfterMergeTitle"\)\}/);
  assert.doesNotMatch(source, /archive clean Paseo workspaces|Archive merged PR workspaces/);
});

test("visible Spanish service-view label uses Neko Agent, without changing the translation key", async () => {
  assert.match(await read("./resources/es.ts"), /inPaseo: "En Neko Agent"/);
});

test("all supported locales brand the open-link action without renaming its key", async () => {
  for (const language of languages) {
    const source = await read(`./resources/${language}.ts`);
    assert.match(source, /openInPaseo: "[^"]*Neko Agent[^"]*"/, language);
    assert.doesNotMatch(source, /"[^"\n]*Paseo[^"\n]*"/, language);
  }
});
