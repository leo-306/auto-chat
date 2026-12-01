// 豆包输入框上方的生成模式入口（「图片生成」「视频生成」）。
// 文案随版本改过：早期叫「图像生成」，2026-11 之后是「图片生成」，
// 所以这里按别名匹配，DOM 查找和点击留在 content.ts。

export const DOUBAO_IMAGE_MODE_LABELS = ["图片生成", "图像生成"] as const;
export const DOUBAO_VIDEO_MODE_LABELS = ["视频生成"] as const;

// 点完模式 chip 到会话真正切过去之间的落定时间：新版先切本地视觉、后落会话类型，
// 立刻发提示词会被当普通对话，模型回「没有可直接调用的图像生成工具」。
export const DOUBAO_MODE_SETTLE_MS = 2_500;

// 模式切换后按钮会变成带「×」的模式标签，空格和关闭符号都不参与比较。
// 新版 chip 还带一个「›」展开箭头（对话 ›、项目 ›），同样要剥掉。
export function normalizeDoubaoModeLabel(label: string): string {
  return label.replace(/[×✕✖›»>]/g, "").replace(/\s+/g, "").trim();
}

export function matchesDoubaoModeLabel(label: string, candidates: readonly string[]): boolean {
  const normalized = normalizeDoubaoModeLabel(label);
  if (!normalized) return false;
  return candidates.some(candidate => normalizeDoubaoModeLabel(candidate) === normalized);
}

// 按钮文案可能在 innerText、aria-label 或 title 里，三个位置都要看。
export function doubaoElementMatchesMode(
  texts: readonly (string | null | undefined)[],
  candidates: readonly string[]
): boolean {
  return texts.some(text => typeof text === "string" && matchesDoubaoModeLabel(text, candidates));
}

// 豆包把图片请求当普通对话、或生图通道限流时，回复措辞每次都不一样，实测到的样本：
//   「我当前没有直接生成图片的工具能力，无法按你的 JOB_ID 直接调用生图并输出图片」
//   「我当前没有可以直接生成图片的图像生成工具，无法按你的 JOB_ID 执行出图」
//   「当前没有可用的图像生成工具，你可以稍后再试，或者更换其他支持生图的入口」
//   「当前我无法直接执行该图像生成任务，没有可用的图像生成工具可以调用」
//   「当前我无法直接执行图片生成调用，请你在生图入口提交该提示词」
// 只要出现「否定词 + 生图能力」这种组合就认，宁可多重发一次也别让任务白白失败。
const DOUBAO_NO_IMAGE_TOOL_REPLY =
  /(没有|无法|不支持|缺少|不可用|失败)[^。！？\n]{0,24}(图像生成工具|图片生成工具|生图工具|生图能力|生图入口|图片生成调用|生成图片的工具|文生图)/;

export function isDoubaoNoImageToolReply(platform: string, assistantText: string): boolean {
  return platform === "doubao" && DOUBAO_NO_IMAGE_TOOL_REPLY.test(assistantText ?? "");
}

// 不用等冷却：出现这类回复时，当场把「图片生成」重新点一次、模型重选一次再发，
// 基本一次就能过（实测失败后原地重做即可出图）。最多重做 2 次。
export const DOUBAO_NO_IMAGE_TOOL_MAX_RETRY = 2;
