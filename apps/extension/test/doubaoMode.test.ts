import { describe, expect, it } from "vitest";
import {
  DOUBAO_IMAGE_MODE_LABELS,
  DOUBAO_VIDEO_MODE_LABELS,
  doubaoElementMatchesMode,
  isDoubaoNoImageToolReply,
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

describe("豆包「没有图像生成工具」回复识别", () => {
  // 全部取自 2026-12-01 真实任务回复原文
  const samples = [
    "很抱歉，我当前没有直接生成图片的工具能力，无法按照该指令直接出图。你可以把这段提示词复制到支持文生图的生图平台执行生成。",
    "很抱歉，我当前没有可以直接生成图片的图像生成工具，无法按你的 JOB_ID 执行出图。你可以在豆包生图入口粘贴这段提示词进行生成。",
    "很抱歉，当前没有可用的图像生成工具，无法按你的要求生成这张图片。你可以稍后再试，或者更换其他支持生图的入口。",
    "很抱歉，当前我无法直接执行该图像生成任务，没有可用的图像生成工具可以调用。",
    "很抱歉，当前我无法直接执行图片生成调用，请你在生图入口提交该提示词进行生成。"
  ];

  it("识别出所有实测文案", () => {
    for (const text of samples) {
      expect(isDoubaoNoImageToolReply("doubao", text)).toBe(true);
    }
  });

  it("其他平台和正常回复不误判", () => {
    expect(isDoubaoNoImageToolReply("gpt", samples[0])).toBe(false);
    expect(isDoubaoNoImageToolReply("doubao", "已经为你生成好了，见上方图片。")).toBe(false);
    expect(isDoubaoNoImageToolReply("doubao", "")).toBe(false);
  });
});
