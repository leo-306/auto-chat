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
