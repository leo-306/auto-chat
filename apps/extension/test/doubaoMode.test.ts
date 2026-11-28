import { describe, expect, it } from "vitest";
import {
  DOUBAO_IMAGE_MODE_LABELS,
  DOUBAO_VIDEO_MODE_LABELS,
  doubaoElementMatchesMode,
  matchesDoubaoModeLabel,
  normalizeDoubaoModeLabel
} from "../src/doubaoMode.js";

describe("豆包模式按钮文案匹配", () => {
  it("新旧两种图片入口文案都认", () => {
    expect(matchesDoubaoModeLabel("图片生成", DOUBAO_IMAGE_MODE_LABELS)).toBe(true);
    expect(matchesDoubaoModeLabel("图像生成", DOUBAO_IMAGE_MODE_LABELS)).toBe(true);
    expect(matchesDoubaoModeLabel("视频生成", DOUBAO_IMAGE_MODE_LABELS)).toBe(false);
  });

  it("忽略空格和关闭符号", () => {
    expect(normalizeDoubaoModeLabel("图片 生成 ×")).toBe("图片生成");
    expect(matchesDoubaoModeLabel(" 图片生成 × ", DOUBAO_IMAGE_MODE_LABELS)).toBe(true);
    expect(matchesDoubaoModeLabel("视频生成 ×", DOUBAO_VIDEO_MODE_LABELS)).toBe(true);
  });

  it("不匹配包含模式名的长文案", () => {
    expect(matchesDoubaoModeLabel("图片生成设置", DOUBAO_IMAGE_MODE_LABELS)).toBe(false);
    expect(matchesDoubaoModeLabel("", DOUBAO_IMAGE_MODE_LABELS)).toBe(false);
  });

  it("innerText 为空时回退到 aria-label / title", () => {
    expect(doubaoElementMatchesMode(["", null, "图片生成"], DOUBAO_IMAGE_MODE_LABELS)).toBe(true);
    expect(doubaoElementMatchesMode([undefined, null], DOUBAO_IMAGE_MODE_LABELS)).toBe(false);
  });
});
