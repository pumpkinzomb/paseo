import { expect, test, vi } from "vitest";
import { discoverPublicOpportunity, listedOpportunities, publicInterests, verifyPublicOpportunity } from "./proactive-public-sources.js";

const now = Date.parse("2026-12-04T15:00:00Z");
const page = '<a href="#" onclick="btnBizView(\'179929\',\'N\')">스타트업 IR 피칭 참가기업 모집</a>';
const details = '<meta property="og:title" content="스타트업 IR 피칭 참가기업 모집"/>' +
  '<p class="txt" id="rcptPeriod">2026-12-01 ~ 2026-12-10&nbsp;18:00</p>';

test("derives a public topic from a normal commitment without needing a mailbox or search query", () => {
  expect(publicInterests("피치덱 준비 중이라 IR 피드백 받고 싶어")).toEqual({ topics: ["ir"], muted: false });
  expect(publicInterests("투자 상담 추천은 알려주지 마")).toEqual({ topics: ["funding"], muted: true });
  expect(publicInterests("데몬 테스트해")).toEqual({ topics: [], muted: false });
  expect(listedOpportunities(page, ["funding"])).toEqual([]);
});

test("reads only the fixed official source, verifies the corresponding notice and date, and rejects ineligible open calls", async () => {
  const network = vi.fn<typeof fetch>(async (input, options) => {
    const url = new URL(String(input));
    expect(url.origin).toBe("https://www.k-startup.go.kr");
    expect(options).toMatchObject({ method: "GET", redirect: "error", credentials: "omit" });
    if (url.pathname.endsWith("mainSectionChNaviList.do")) {
      expect(url.search).toBe("");
      return new Response(page + page.replace("179929", "180001").replace("'N'", "'Y'"));
    }
    expect([...url.searchParams.keys()].sort()).toEqual(["pbancEndYn", "pbancSn", "schM"]);
    return new Response(details);
  });
  const found = await discoverPublicOpportunity(["ir"], now, new AbortController().signal, network);
  expect(found).toMatchObject([{ id: "179929", topic: "ir", dueDate: "2026-12-10" }]);
  expect(network).toHaveBeenCalledTimes(2);
  const [candidate] = listedOpportunities(page, ["ir"]);
  expect(verifyPublicOpportunity(candidate!, details, Date.parse("2026-12-11T01:00:00Z"))).toBeNull();
  expect(verifyPublicOpportunity(candidate!, details.replace("12-10", "12-31"), now)).toBeNull();
  expect(verifyPublicOpportunity(candidate!, details + '<p class="tit">신청대상</p><p class="txt">재도전자</p>', now)).toBeNull();
  expect(verifyPublicOpportunity(candidate!, details.replace("스타트업", "다른"), now)).toBeNull();
});
