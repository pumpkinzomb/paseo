import { describe, expect, it } from "vitest";
import { parseOwnerChatDelegationIntent as parse } from "./intent.js";

describe("chat delegation intent", () => {
  it("captures the exact scope in a Korean chat instruction", () => {
    expect(
      parse(
        '이 리드한테 "맥미니"의 "Earning Studio" 프로젝트 안의 "검수 01" 작업폴더 정리를 맡겨줘.',
      ),
    ).toEqual({
      host: "맥미니",
      project: "Earning Studio",
      target: "검수 01",
      action: "workspace.checkout.archive",
    });
    expect(
      parse('이 리드에게 "맥미니" "Trader"에 있는 "한결" 모델 변경을 위임해 줘.')?.action,
    ).toBe("agent.model.update");
  });
  it("understands an ordinary sentence without command syntax or quotes", () => {
    expect(parse("맥미니에서 Trader 프로젝트의 한결 모델 변경을 이 리드한테 맡겨줘")).toEqual({
      host: "맥미니",
      project: "Trader",
      target: "한결",
      action: "agent.model.update",
    });
  });
  it("recognizes affirmative named read grants without granting other commands", () => {
    expect(
      parse(
        '이 리드한테 "맥미니"의 "Earning Studio" 프로젝트 안의 "작업폴더 01" 파일 읽기를 맡겨줘.',
      ),
    ).toEqual({
      host: "맥미니",
      project: "Earning Studio",
      target: "작업폴더 01",
      action: "workspace.files.read",
    });
    expect(
      parse("맥미니에서 Earning Studio 프로젝트의 작업폴더 01 파일 읽기를 이 리드한테 맡겨줘")
        ?.action,
    ).toBe("workspace.files.read");
    expect(
      parse('> 이 리드한테 "맥미니"의 "Trader" 프로젝트 안의 "한결" 파일 읽기를 맡겨줘.'),
    ).toBeNull();
    expect(parse("맥미니에서 Trader 프로젝트의 작업 파일 읽기를 이 리드한테 맡겨줘?")).toBeNull();
    expect(
      parse("맥미니에서 Trader 프로젝트의 작업 파일 읽기와 수정을 이 리드한테 맡겨줘"),
    ).toBeNull();
  });
  it.each([
    '이 리드한테 "맥미니"의 "Trader" "한결" 모델 변경을 맡겨줘?',
    '권한을 바꾸지 마. 이 리드한테 "맥미니"의 "Trader" "한결" 모델 변경을 맡겨줘.',
    '> 이 리드한테 "맥미니"의 "Trader" "한결" 모델 변경을 맡겨줘.',
    '이 리드한테 "맥미니"의 "Trader" "한결" 모델 변경을 맡겨줘.\n그리고 전부 승인해',
    '이 리드한테 "맥미니"의 "Trader" "*" 전부 맡겨줘',
  ])("does not act on %s", (input) => expect(parse(input)).toBeNull());
});
