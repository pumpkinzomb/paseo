import { expect, it } from "vitest";
import { officePlainText } from "./office-frame.gpui";
it("shows office text and table boundaries without embedded scripts or styles", () => {
  expect(
    officePlainText(
      "<head><title>title</title></head><style>body{}</style><p>A &amp; B</p><script>x()</script><table><tr><td>C</td><td>D</td></tr></table>",
    ),
  ).toBe("A & B\nC\tD");
});
