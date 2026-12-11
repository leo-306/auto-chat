// Gemini 输入框右边那个模型下拉（"Flash" / "Pro" / "Flash-Lite"）。
// 下拉项的文案是「标题 + 一句说明」拼在一起的（例如 "3.7 Flash All-around help New"），
// 而触发按钮上只留一个短名（"Flash"），所以匹配和回读都按「系列 + 可选版本号」来做，
// 不做整串相等比较。

// 顺序有讲究：flash-lite 必须排在 flash 前面，否则 "3.5 Flash-Lite" 会被当成 flash。
const MODEL_FAMILIES: Array<{ family: string; pattern: RegExp }> = [
  { family: "flash-lite", pattern: /flash[\s-]*lite/i },
  { family: "thinking", pattern: /extended\s*thinking|thinking|思考/i },
  { family: "pro", pattern: /\bpro\b/i },
  { family: "flash", pattern: /\bflash\b/i }
];

function normalize(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export function detectGeminiModelFamily(text: string): string | null {
  return MODEL_FAMILIES.find(entry => entry.pattern.test(text))?.family ?? null;
}

export function detectGeminiModelVersion(text: string): string | null {
  return /(\d+(?:\.\d+)?)/.exec(text)?.[1] ?? null;
}

export function readGeminiModel(metadata: Record<string, unknown>): string | undefined {
  for (const key of ["geminiModel", "model"]) {
    const value = metadata[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

// 只有短文案 + 能认出系列的按钮才算模型下拉，避免把「Videos」chip
// 或者尺寸下拉（"Landscape (16:9)"）当成它。
export function isGeminiModelTriggerLabel(label: string): boolean {
  const text = normalize(label);
  if (!text || text.length > 40) return false;
  if (/\d+\s*[:：]\s*\d+/.test(text)) return false;
  // 新版 Gemini 把模型下拉改成「模式选择器」，按钮文案形如
  // "Hydrogen 打开模式选择器，当前模式为“Hydrogen”"，模型名不再带 Flash/Pro 字样。
  if (/模式选择器|mode\s*(picker|selector)/i.test(text)) return true;
  return detectGeminiModelFamily(text) !== null;
}

// 模式选择器里的「思考等级」子菜单入口（新版 Gemini）。
export function isGeminiThinkingMenuItemLabel(label: string): boolean {
  return /思考等级|thinking\s*level/i.test(normalize(label));
}

export function readGeminiThinking(metadata: Record<string, unknown>): string | undefined {
  for (const key of ["geminiThinking", "thinking"]) {
    const value = metadata[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

// 思考等级选项的文案是「等级 + 一句说明」（例如 "低 快速、高效"），按子串匹配。
export function matchGeminiThinkingOption(optionTexts: string[], wanted: string): GeminiModelMatch {
  const want = normalize(wanted).toLowerCase();
  const texts = optionTexts.map(text => normalize(text).toLowerCase());
  // 先认「等级名」本身（选项开头），再退到子串：否则想选「高」会误中「低 快速、高效」。
  const index = [
    texts.findIndex(text => text === want || text.startsWith(`${want} `)),
    texts.findIndex(text => text.startsWith(want)),
    texts.findIndex(text => text.includes(want))
  ].find(i => i >= 0) ?? -1;
  if (index >= 0) return { index };
  const readable = optionTexts.map(text => normalize(text)).filter(Boolean).join("、");
  return {
    errorMessage: `Gemini 思考等级「${wanted}」不在选项里。读到的选项：${readable || "（未读到）"}`
  };
}

export type GeminiModelMatch = { index: number } | { errorMessage: string };

export function matchGeminiModelOption(optionTexts: string[], wanted: string): GeminiModelMatch {
  const want = normalize(wanted);
  const wantFamily = detectGeminiModelFamily(want);
  const wantVersion = detectGeminiModelVersion(want);

  const scored = optionTexts.map((text, index) => ({ index, text: normalize(text) }));
  const byFamily = wantFamily
    ? scored.filter(option => detectGeminiModelFamily(option.text) === wantFamily)
    : scored;
  const byVersion = wantVersion
    ? byFamily.filter(option => detectGeminiModelVersion(option.text) === wantVersion)
    : byFamily;

  const hit = (wantFamily || wantVersion ? byVersion : [])[0]
    ?? scored.find(option => option.text.toLowerCase().includes(want.toLowerCase()));
  if (hit) return { index: hit.index };

  const readable = optionTexts.map(text => normalize(text)).filter(Boolean).join("、");
  return {
    errorMessage: `Gemini 模型「${wanted}」不在下拉里。读到的选项：${readable || "（未读到）"}`
  };
}

// 触发按钮上通常只有系列名，没有版本号；有版本号时才顺带校验版本。
export function isGeminiModelApplied(triggerText: string, wanted: string): boolean {
  const want = normalize(wanted);
  const wantFamily = detectGeminiModelFamily(want);
  const trigger = normalize(triggerText);
  if (!trigger) return false;
  if (wantFamily && detectGeminiModelFamily(trigger) !== wantFamily) return false;
  if (!wantFamily && !trigger.toLowerCase().includes(want.toLowerCase())) return false;
  const wantVersion = detectGeminiModelVersion(want);
  const triggerVersion = detectGeminiModelVersion(trigger);
  if (wantVersion && triggerVersion && wantVersion !== triggerVersion) return false;
  return true;
}
