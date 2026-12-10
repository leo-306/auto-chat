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

// 另一类更隐蔽的「软拒绝」：不报错、也不出图，只用一句道歉把请求推回来，
// 顺手给几个替代方案征求意见（「…你要吗？」），等于把球踢回给人等回话。
// 实测样本（2026-12-08）：
//   「抱歉，我无法直接生成该 JOB_ID 对应的图片。如果你需要，我可以帮你把这段提示词
//     优化成可直接用于生图工具的版本，或者继续调整画面细节，你要吗？」
//   「Sorry, I can't generate the image for that JOB_ID directly.」
// 这类话术和上面那条不同：动词被「直接」隔开、工具名出现在老远的一句替代方案里，
// 所以两条正则都不命中，任务只能干等宽限期。这里退一步，只认道歉词本身：
// 调用点已经限定在「图片任务 + 回复已结束 + 一张图都没有」，
// 正常出图时的客套话（「抱歉让你久等了，图片已生成」）走不到这里。
const DOUBAO_APOLOGY_PATTERN = /抱歉|对不起|不好意思|sorry|apolog/i;

export function isDoubaoApologyReply(platform: string, assistantText: string): boolean {
  return platform === "doubao" && DOUBAO_APOLOGY_PATTERN.test(assistantText ?? "");
}

// 豆包消息节点 [data-message-id] 没有统一的 author-role 属性，只能靠首行 JOB_ID 区分用户消息。
// 不能用整段 /JOB_ID:/：豆包拒绝生图时常常复述「不能直接执行 JOB_ID: xxx 的生图任务」，
// 导致助手回复被误判成最新一条 user turn，scope 的 assistantIndex 变成 null，监控失明。
// 图片/视频模式下，豆包会在用户气泡最前面自动拼上「生成图片：」「生成视频：」前缀，允许它出现在首行。
const DOUBAO_USER_TURN_PREFIX =
  /^(?:(?:生成图片|图片生成|图像生成|生成视频|视频生成)\s*[：:]\s*)?JOB_ID:\s*\S+/;

export function isDoubaoUserTurnText(text: string): boolean {
  return DOUBAO_USER_TURN_PREFIX.test((text ?? "").trimStart());
}

// 追问文案里必须带 JOB_ID，这不是凑数：产物图的归属靠「含 JOB_ID 的那条 user turn」
// 圈定（findLatestJobConversationScope），下一条不含 JOB_ID 的 user turn 会把这一轮
// 出图挡在 scope 外面，任务就永远采不到图。所以追问要自带 JOB_ID，才能把自己
// 变成新的 scope 锚点，同时让 countJobUserTurns 也数得到这次提交。
export function doubaoContinueNudgePrompt(jobId: string): string {
  return [
    `JOB_ID: ${jobId}`,
    "继续生图，直接按上面的要求生成图片就行：不用解释原因，不用征求我的同意，也不要改写或优化上面的提示词。"
  ].join("\n");
}

// 追问不用刷新、也不用等冷却：重新切一次生图入口 + 一句「继续」把话接回去，多数情况下一轮就出图。
// 给 3 次机会，仍不出图就交回原来的失败判定（failed_retryable）。
export const DOUBAO_REFUSAL_NUDGE_MAX = 3;

// 回复是流式输出的，正文可能还没写完就被判「已结束」，先稳 8 秒再插话，
// 免得把一条正在生成的正常回复打断成两次请求。
export const DOUBAO_REFUSAL_NUDGE_STABLE_MS = 8_000;

// 豆包网页端 2026-12 改版后，第一次进入「图片生成」模式发送提示词，常常仍被当成普通对话
// 回复一整段纯文字（不限于道歉或「没有生图工具」固定话术，比如「收到，但是我这边不能直接执行…」
// 或「我已经把提示词整理好，要不要帮你…」）。只要在生图任务里 AI 已经回复结束、内容是纯文字
// 且一张图都没有，稳定 8 秒后就重选一次生图入口并发送继续提示词。
export function shouldNudgeDoubaoTextOnlyImageReply(input: {
  platform: string;
  mode: string;
  assistantText: string;
  loadedImageCount: number;
  isGenerating: boolean;
  nudgeCount: number;
  completedWithoutImagesAt: number;
  now: number;
}): boolean {
  if (input.platform !== "doubao" || input.mode !== "image") return false;
  if (input.isGenerating || input.loadedImageCount > 0) return false;
  if (input.nudgeCount >= DOUBAO_REFUSAL_NUDGE_MAX) return false;
  if (!input.assistantText.trim()) return false;
  return input.completedWithoutImagesAt > 0 &&
    input.now - input.completedWithoutImagesAt >= DOUBAO_REFUSAL_NUDGE_STABLE_MS;
}

export const shouldNudgeDoubaoImageRefusal = shouldNudgeDoubaoTextOnlyImageReply;

// 豆包对图片卡片有可视区/前台懒加载：标签页在后台或图片未滚入视口时，
// <img> 不会挂出真实 src，监控会一直看到 pageImageCount=0 直到 5 分钟停滞超时。
// 当豆包生图任务超过 30 秒无变化且尚未凑齐图片时，按固定间隔激活一次标签页并滚到底部触发懒加载。
export const DOUBAO_IMAGE_WAKE_INTERVAL_MS = 30_000;

export function shouldWakeDoubaoImageTab(input: {
  platform: string;
  mode: string;
  loadedImageCount: number;
  expectedImageCount: number;
  isGenerating: boolean;
  idleMs: number;
  lastWakeAt: number;
  now: number;
}): boolean {
  if (input.platform !== "doubao" || input.mode !== "image") return false;
  if (input.loadedImageCount >= input.expectedImageCount) return false;
  if (input.isGenerating) return false;
  if (input.idleMs < DOUBAO_IMAGE_WAKE_INTERVAL_MS) return false;
  return input.lastWakeAt === 0 || input.now - input.lastWakeAt >= DOUBAO_IMAGE_WAKE_INTERVAL_MS;
}
