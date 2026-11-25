import { expect, it } from "vite-plus/test";

import { prepareSpeechText } from "./voiceReplies";

it("drops code, markup and link targets but keeps prose", () => {
  const spoken = prepareSpeechText(
    "# 结果\n\n```ts\nconst x = 1;\n```\n看 [文档](https://example.com) 和 `npm test`。<b>完成</b>",
  );
  expect(spoken).toBe("结果 看 文档 和 npm test。 完成");
});

it("cuts a long reply at a sentence boundary", () => {
  const spoken = prepareSpeechText(`${"一".repeat(700)}。${"二".repeat(700)}`, 1_000);
  expect(spoken.length).toBeLessThanOrEqual(1_000);
  expect(spoken.endsWith("。")).toBe(true);
});
