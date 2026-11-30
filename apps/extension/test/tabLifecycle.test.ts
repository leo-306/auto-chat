import { describe, expect, it } from "vitest";
import { shouldKeepTab } from "../src/tabLifecycle.js";

describe("shouldKeepTab", () => {
  it("默认关闭标签页", () => {
    expect(shouldKeepTab({ persistTab: false, metadata: {} })).toBe(false);
  });

  it("续对话任务默认也关闭标签页", () => {
    // 续对话只是复用父任务的标签页，跑完一样回收。
    expect(shouldKeepTab({ persistTab: false, metadata: { parentJobId: "parent_001" } })).toBe(false);
  });

  it("显式 persistTab=true 才保留标签页", () => {
    expect(shouldKeepTab({ persistTab: true, metadata: {} })).toBe(true);
  });

  it("metadata.closeTab=true 覆盖 persistTab 强制关闭", () => {
    expect(shouldKeepTab({ persistTab: true, metadata: { closeTab: true } })).toBe(false);
  });

  it("只认布尔 true，字符串等其他值不算显式开启", () => {
    expect(shouldKeepTab({ persistTab: false, metadata: { closeTab: "true" } })).toBe(false);
  });
});
