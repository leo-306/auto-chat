import { describe, expect, it } from "vitest";
import { findLatestJobConversationScope } from "auto-chat-shared";
import { findGptConversationTurns, gptConversationTurnRole } from "../src/gptConversation.js";

function conversation(messages: { role: string; text: string }[]) {
  // 对应实页：同一外层容器内，用户和助手各有一个带角色标题的消息块。
  const headings = messages.map(({ role, text }) => {
    const heading = { getAttribute: () => role, parentElement: null as HTMLElement | null };
    heading.parentElement = {
      innerText: text,
      querySelector: () => heading
    } as unknown as HTMLElement;
    return heading;
  });
  const root = {
    querySelectorAll: () => headings
  } as unknown as ParentNode;
  return findGptConversationTurns(root);
}

describe("GPT conversation role headings", () => {
  it("separates a user prompt from its image reply inside one outer turn", () => {
    const turns = conversation([
      { role: "user", text: "JOB_ID: image_job\n生成一张图片" },
      { role: "assistant", text: "" }
    ]);
    expect(turns).toHaveLength(2);
    expect(turns[0]).not.toBe(turns[1]);
    expect(turns.map(gptConversationTurnRole)).toEqual(["user", "assistant"]);
    expect(findLatestJobConversationScope(turns.map(turn => ({
      role: gptConversationTurnRole(turn), text: turn.innerText
    })), "image_job")).toEqual({ userIndex: 0, assistantIndex: 1, nextUserIndex: null });
  });

  it("uses the latest retry and stops before a different job's response", () => {
    const turns = conversation([
      { role: "user", text: "JOB_ID: image_job" },
      { role: "assistant", text: "旧图" },
      { role: "user", text: "JOB_ID: image_job" },
      { role: "assistant", text: "新图" },
      { role: "user", text: "JOB_ID: next_job" },
      { role: "assistant", text: "其他图" }
    ]);
    expect(findLatestJobConversationScope(turns.map(turn => ({
      role: gptConversationTurnRole(turn), text: turn.innerText
    })), "image_job")).toEqual({ userIndex: 2, assistantIndex: 3, nextUserIndex: 4 });
  });

  it("ignores unrelated headings and tolerates legacy pages without role headings", () => {
    expect(conversation([{ role: "system", text: "说明" }])).toEqual([]);
    expect(conversation([])).toEqual([]);
    expect(gptConversationTurnRole({ querySelector: () => null } as unknown as HTMLElement)).toBe("other");
  });
});
