// 任务结束后标签页的去留。这里只放纯逻辑，方便脱离 chrome API 做单测，
// 真正的 chrome.tabs.remove 在 background.ts 里执行。

export type TabRetentionInput = {
  persistTab: boolean;
  metadata: Record<string, unknown>;
};

// 默认一切任务（含续对话任务）完成后都关闭标签页：续对话靠 parentJobId 复用标签页，
// 跑完就该回收。只有显式 persistTab=true 才保留；metadata.closeTab=true 是显式关闭，
// 优先级高于 persistTab，用来把之前刻意留住的标签页收掉。
export function shouldKeepTab({ persistTab, metadata }: TabRetentionInput): boolean {
  if (metadata.closeTab === true) return false;
  return persistTab === true;
}
