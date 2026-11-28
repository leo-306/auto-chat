// 豆包输入框上方的生成模式入口（「图片生成」「视频生成」）。
// 文案随版本改过：早期叫「图像生成」，2026-11 之后是「图片生成」，
// 所以这里按别名匹配，DOM 查找和点击留在 content.ts。

export const DOUBAO_IMAGE_MODE_LABELS = ["图片生成", "图像生成"] as const;
export const DOUBAO_VIDEO_MODE_LABELS = ["视频生成"] as const;

// 模式切换后按钮会变成带「×」的模式标签，空格和关闭符号都不参与比较。
export function normalizeDoubaoModeLabel(label: string): string {
  return label.replace(/[×✕✖]/g, "").replace(/\s+/g, "").trim();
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
