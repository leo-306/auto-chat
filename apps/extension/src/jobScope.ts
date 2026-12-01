import type { ConversationTurnRole } from "auto-chat-shared";

// 一张产物图只有落在「本 job 的 assistant 消息」里，才算这次任务的输出。
//
// 旧实现是拿整页 <img>，再按 DOM 位置过滤（在 user turn 之后、下一个 user turn
// 之前就算）。豆包聊天列表的 DOM 顺序并不等于消息顺序：上一张图的卡片、预览浮层
// 的残片都排在列表后面，于是复用同一个标签页连跑时，新 job 会把上一张图当成本次
// 产物——提交后几百毫秒、模型还没开始画，计数就已经"够了"，采到的自然是一张旧图，
// 而且往往是它退化成 288x384 的 cthumb 缩略图。
//
// 现在要求图片的归属 turn 必须存在、必须是 assistant、且严格落在本 job 的 user
// turn 与下一条 user turn 之间。不属于任何 turn 的游离节点（预览浮层、虚拟列表
// 残片）一律不算。
export function isJobScopedAssistantImage(params: {
  ownerIndex: number | null;
  ownerRole: ConversationTurnRole | null;
  userIndex: number;
  nextUserIndex: number | null;
}): boolean {
  const { ownerIndex, ownerRole, userIndex, nextUserIndex } = params;
  if (ownerIndex === null || ownerRole !== "assistant") return false;
  if (ownerIndex <= userIndex) return false;
  if (nextUserIndex !== null && ownerIndex >= nextUserIndex) return false;
  return true;
}

// 豆包在新一轮的 assistant 行里会先把上一轮的图残留在前面，新图追加在后面
// （实测同一条空文本助手行里能同时出现上轮的图和本轮的图）。所以本轮的产物
// 一定取自 scope 里 DOM 顺序最靠后的 N 张，而不是最前面 N 张——取前面会稳定
// 拿到上一张旧图，reuse 标签页时尤其明显。
export function pickLatestJobImages<T>(images: T[], expected: number): T[] {
  if (expected <= 0) return [];
  if (images.length <= expected) return images;
  return images.slice(images.length - expected);
}
