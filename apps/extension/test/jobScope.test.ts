import { describe, expect, it } from "vitest";
import { isJobScopedAssistantImage, pickLatestJobImages } from "../src/jobScope.js";

describe("job scoped image ownership", () => {
  it("counts an image inside the assistant turn that follows this job's user turn", () => {
    expect(isJobScopedAssistantImage({
      ownerIndex: 5,
      ownerRole: "assistant",
      userIndex: 4,
      nextUserIndex: null
    })).toBe(true);
  });

  it("ignores images from an earlier job in the same reused tab", () => {
    // 上一轮的 assistant turn 排在本次 user turn 之前：复用标签页时正是这种残留
    expect(isJobScopedAssistantImage({
      ownerIndex: 2,
      ownerRole: "assistant",
      userIndex: 4,
      nextUserIndex: null
    })).toBe(false);
  });

  it("ignores images that belong to no conversation turn at all", () => {
    // 预览浮层残片、虚拟列表残片不在任何 [data-message-id] 行里
    expect(isJobScopedAssistantImage({
      ownerIndex: null,
      ownerRole: null,
      userIndex: 4,
      nextUserIndex: null
    })).toBe(false);
  });

  it("ignores uploaded source images sitting inside the user turn", () => {
    expect(isJobScopedAssistantImage({
      ownerIndex: 4,
      ownerRole: "user",
      userIndex: 4,
      nextUserIndex: null
    })).toBe(false);
  });

  it("ignores images after the next user turn", () => {
    expect(isJobScopedAssistantImage({
      ownerIndex: 7,
      ownerRole: "assistant",
      userIndex: 4,
      nextUserIndex: 6
    })).toBe(false);
  });

  it("still counts the assistant turn between this job and the next user turn", () => {
    expect(isJobScopedAssistantImage({
      ownerIndex: 5,
      ownerRole: "assistant",
      userIndex: 4,
      nextUserIndex: 6
    })).toBe(true);
  });
});

describe("latest job image picking", () => {
  it("takes the tail when stale images sit in front of this turn's output", () => {
    expect(pickLatestJobImages(["old-a", "old-b", "new-1"], 1)).toEqual(["new-1"]);
  });

  it("keeps generation order for a multi-image turn", () => {
    expect(pickLatestJobImages(["old-1", "new-1", "new-2", "new-3", "new-4"], 4))
      .toEqual(["new-1", "new-2", "new-3", "new-4"]);
  });

  it("returns everything when fewer images than expected", () => {
    expect(pickLatestJobImages(["only"], 3)).toEqual(["only"]);
  });
});
