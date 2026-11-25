import type { ConversationTurnRole } from "auto-chat-shared";

export function findGptConversationTurns(root: ParentNode): HTMLElement[] {
  // 当前 GPT 把问答放在同一 data-turn-key 中；每个角色标题的父节点才是独立消息。
  return [...root.querySelectorAll<HTMLElement>("h4[data-conversation-role]")]
    .filter(heading => /^(user|assistant)$/.test(heading.getAttribute("data-conversation-role") ?? ""))
    .map(heading => heading.parentElement)
    .filter((turn): turn is HTMLElement => turn !== null);
}

export function gptConversationTurnRole(turn: HTMLElement): ConversationTurnRole {
  const role = turn.querySelector("h4[data-conversation-role]")?.getAttribute("data-conversation-role");
  return role === "user" || role === "assistant" ? role : "other";
}
