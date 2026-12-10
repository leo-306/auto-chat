import { describe, expect, it } from "vitest";
import {
  DOUBAO_IMAGE_MODE_LABELS,
  DOUBAO_VIDEO_MODE_LABELS,
  DOUBAO_IMAGE_WAKE_INTERVAL_MS,
  DOUBAO_REFUSAL_NUDGE_MAX,
  DOUBAO_REFUSAL_NUDGE_STABLE_MS,
  doubaoContinueNudgePrompt,
  doubaoElementMatchesMode,
  isDoubaoApologyReply,
  isDoubaoNoImageToolReply,
  isDoubaoUserTurnText,
  matchesDoubaoModeLabel,
  normalizeDoubaoModeLabel,
  shouldNudgeDoubaoImageRefusal,
  shouldNudgeDoubaoTextOnlyImageReply,
  shouldWakeDoubaoImageTab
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

describe("豆包「抱歉」软拒绝追问", () => {
  // 2026-12-08 真实回复：动词被「直接」隔开、工具名远在替代方案里，
  // 「没有生图工具」和 media refusal 两条正则都不命中，只能靠道歉词识别。
  const screenshotReply =
    "抱歉，我无法直接生成该 JOB_ID 对应的图片。如果你需要，我可以帮你把这段提示词优化成可直接用于生图工具的版本，或者继续调整画面细节，你要吗？";

  it("识别出截图里的软拒绝，且两条老正则都不命中", () => {
    expect(isDoubaoApologyReply("doubao", screenshotReply)).toBe(true);
    expect(isDoubaoNoImageToolReply("doubao", screenshotReply)).toBe(false);
  });

  it("中英文道歉都能认，非豆包平台不认", () => {
    expect(isDoubaoApologyReply("doubao", "Sorry, I can't generate the image for that JOB_ID directly.")).toBe(true);
    expect(isDoubaoApologyReply("doubao", "对不起，我无法按这个要求出图。")).toBe(true);
    expect(isDoubaoApologyReply("gpt", screenshotReply)).toBe(false);
    expect(isDoubaoApologyReply("doubao", "")).toBe(false);
    expect(isDoubaoApologyReply("doubao", "图片已生成，见上方。")).toBe(false);
  });

  it("追问文案必须带 JOB_ID，否则图片 scope 认不到这一轮", () => {
    const prompt = doubaoContinueNudgePrompt("huicun_cover_poster_9x16");
    expect(prompt).toContain("JOB_ID: huicun_cover_poster_9x16");
    // 追问要明确堵掉「要不要我帮你优化提示词」这个岔口
    expect(prompt).toMatch(/不要|不用/);
    expect(prompt).toMatch(/提示词/);
  });

  const baseCase = {
    platform: "doubao",
    mode: "image",
    assistantText: screenshotReply,
    loadedImageCount: 0,
    isGenerating: false,
    nudgeCount: 0,
    completedWithoutImagesAt: 1_000,
    now: 1_000 + DOUBAO_REFUSAL_NUDGE_STABLE_MS
  };

  it("回复稳下来之后才追问", () => {
    expect(shouldNudgeDoubaoImageRefusal(baseCase)).toBe(true);
    expect(shouldNudgeDoubaoImageRefusal({
      ...baseCase,
      now: baseCase.completedWithoutImagesAt + DOUBAO_REFUSAL_NUDGE_STABLE_MS - 1
    })).toBe(false);
    expect(shouldNudgeDoubaoImageRefusal({ ...baseCase, completedWithoutImagesAt: 0 })).toBe(false);
  });

  it("追问次数用满、已经出图、还在生成、空回复、非图片任务都不再追问", () => {
    expect(shouldNudgeDoubaoImageRefusal({ ...baseCase, nudgeCount: DOUBAO_REFUSAL_NUDGE_MAX })).toBe(false);
    expect(shouldNudgeDoubaoImageRefusal({ ...baseCase, loadedImageCount: 1 })).toBe(false);
    expect(shouldNudgeDoubaoImageRefusal({ ...baseCase, isGenerating: true })).toBe(false);
    expect(shouldNudgeDoubaoImageRefusal({ ...baseCase, mode: "video" })).toBe(false);
    expect(shouldNudgeDoubaoImageRefusal({ ...baseCase, platform: "gpt" })).toBe(false);
    expect(shouldNudgeDoubaoImageRefusal({ ...baseCase, assistantText: "   " })).toBe(false);
  });

  it("任意全文字回复（无道歉词、无固定工具报错）在回复结束且无图时也触发追问", () => {
    const plainTextReply =
      "收到，但是我这边不能直接执行 JOB_ID: cy_db_haoge 的生图任务，我已经把这份提示词原样整理好，要不要我帮你追加进配置文件？";
    expect(isDoubaoApologyReply("doubao", plainTextReply)).toBe(false);
    expect(isDoubaoNoImageToolReply("doubao", plainTextReply)).toBe(false);
    expect(shouldNudgeDoubaoTextOnlyImageReply({ ...baseCase, assistantText: plainTextReply })).toBe(true);
    expect(shouldNudgeDoubaoTextOnlyImageReply({ ...baseCase, assistantText: "图片已生成，见上方。" })).toBe(true);
    expect(shouldNudgeDoubaoTextOnlyImageReply({
      ...baseCase,
      assistantText: "图片已生成，见上方。",
      loadedImageCount: 1
    })).toBe(false);
  });
});

describe("豆包用户消息首行 JOB_ID 识别", () => {
  it("识别用户发送的 JOB_ID 首行及豆包模式前缀", () => {
    expect(isDoubaoUserTurnText("JOB_ID: cy_db_haoge\n请直接生成一张图片")).toBe(true);
    expect(isDoubaoUserTurnText("生成图片：JOB_ID: cy_db_haoge\n请直接生成一张图片")).toBe(true);
    expect(isDoubaoUserTurnText("生成图片: JOB_ID: cy_db_haoge\n继续生图")).toBe(true);
    expect(isDoubaoUserTurnText("生成视频：JOB_ID: vid_001\n镜头推进")).toBe(true);
  });

  it("助手回复正文里复述 JOB_ID 时不误判为用户消息", () => {
    expect(isDoubaoUserTurnText("收到，但是我这边不能直接执行 JOB_ID: cy_db_haoge 的生图任务")).toBe(false);
    expect(isDoubaoUserTurnText("抱歉，我无法直接生成该 JOB_ID: cy_db_haoge 对应的图片")).toBe(false);
    expect(isDoubaoUserTurnText("")).toBe(false);
  });
});

describe("豆包后台标签页唤醒触发懒加载", () => {
  const base = {
    platform: "doubao",
    mode: "image",
    loadedImageCount: 0,
    expectedImageCount: 1,
    isGenerating: false,
    idleMs: DOUBAO_IMAGE_WAKE_INTERVAL_MS,
    lastWakeAt: 0,
    now: 100_000
  };

  it("豆包生图任务长时间无图时按固定间隔唤醒", () => {
    expect(shouldWakeDoubaoImageTab(base)).toBe(true);
    expect(shouldWakeDoubaoImageTab({ ...base, idleMs: DOUBAO_IMAGE_WAKE_INTERVAL_MS - 1 })).toBe(false);
    expect(shouldWakeDoubaoImageTab({ ...base, lastWakeAt: base.now - DOUBAO_IMAGE_WAKE_INTERVAL_MS + 1 })).toBe(false);
    expect(shouldWakeDoubaoImageTab({ ...base, lastWakeAt: base.now - DOUBAO_IMAGE_WAKE_INTERVAL_MS })).toBe(true);
  });

  it("已出齐图、仍在生成、非豆包或非图片任务不唤醒", () => {
    expect(shouldWakeDoubaoImageTab({ ...base, loadedImageCount: 1 })).toBe(false);
    expect(shouldWakeDoubaoImageTab({ ...base, isGenerating: true })).toBe(false);
    expect(shouldWakeDoubaoImageTab({ ...base, platform: "gpt" })).toBe(false);
    expect(shouldWakeDoubaoImageTab({ ...base, mode: "text" })).toBe(false);
  });
});
