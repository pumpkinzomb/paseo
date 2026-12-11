import { expect, test } from "vitest";
import { parseOwnerProjectEditIntent } from "./project-edit-intent.js";

test("finds only a single affirmatively named project for a natural Korean edit request", () => {
  const labels = ["Gauntlet", "Other Project"];
  for (const text of [
    "Gauntlet의 README랑 설계 문서 수정해줘",
    "gauntlet 프로젝트에서 문서 세 개 고쳐줘.",
    "Gauntlet 문서 업데이트 해주세요",
  ])
    expect(parseOwnerProjectEditIntent(text, labels)).toEqual({ projectLabel: "Gauntlet" });
  for (const text of [
    "Gauntlet 문서 수정해줘?",
    "Gauntlet은 수정하지 말고 Other Project 문서 수정해줘",
    "'Gauntlet 문서 수정해줘'라고 말했어",
    "Gauntlet과 Other Project 둘 다 수정해줘",
    "Gauntlet에서 Other Project로 이동하고 수정해줘",
    "Gauntlet 문서 수정하지 마",
    "Gauntlet 파일 삭제하고 수정해줘",
    "다른 프로젝트 문서 수정해줘",
    "Gauntlet-old 문서 수정해줘",
    "Gauntlet 문서 수정해줘\nOther Project도",
  ])
    expect(parseOwnerProjectEditIntent(text, labels), text).toBeNull();
  expect(
    parseOwnerProjectEditIntent("Gauntlet 문서 수정해줘", ["Gauntlet", "gauntlet"]),
  ).toBeNull();
});
