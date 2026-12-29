// @vitest-environment jsdom
import React from "react";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { i18n } from "@/i18n/i18next";
import { QuestionFormCard } from "./question-form-card";

// Use the same plain-text renderer as the existing question-form browser tests.
void i18n;
vi.mock("@/components/markdown/renderer", () => ({
  MarkdownRenderer: ({ text }: { text: string }) => <span>{text}</span>,
}));
afterEach(cleanup);

const prompt = "로컬 페이지에서 제목을 확인해 주세요.";
const question = {
  header: "제목 확인",
  question: prompt,
  options: [{ label: "확인했어요" }, { label: "나중에 할게요" }],
  multiSelect: false,
};
const permission = {
  key: "fixture",
  agentId: "demo",
  request: {
    id: "fixture",
    provider: "claude",
    name: "AskUserQuestion",
    kind: "question",
    input: { questions: [question] },
  },
} as const;
it("keeps a manual task with no tab binding in the ordinary question form", () => {
  const onRespond = vi.fn();
  const view = render(
    <QuestionFormCard
      permission={permission}
      onRespond={onRespond}
      isResponding={false}
      responseError={null}
    />,
  );
  expect(view.getByText(prompt)).toBeTruthy();
  expect(view.queryByTestId("manual-browser-handoff")).toBeNull();
  expect(view.queryByRole("combobox")).toBeNull();
  fireEvent.click(view.getByRole("radio", { name: "확인했어요" }));
  expect(onRespond).not.toHaveBeenCalled();
  fireEvent.click(view.getByTestId("question-form-primary-action"));
  expect(onRespond).toHaveBeenCalledTimes(1);
  expect(onRespond.mock.calls[0][0].updatedInput.answers).toMatchObject({ [prompt]: "확인했어요" });
});
