export function isDoubaoDownloadControl(element: HTMLElement): boolean {
  const descriptor = [
    element.getAttribute("aria-label"),
    element.title,
    element.innerText,
    element.getAttribute("data-testid"),
    element.getAttribute("data-test-id"),
    element.getAttribute("data-action"),
    element.getAttribute("name"),
    element.className,
    element.outerHTML
  ].filter((value): value is string => typeof value === "string" && value.length > 0).join(" ");

  return /download|save(?:[-_ ]?(?:image|picture))?|\u4e0b\u8f7d(?:\u539f\u56fe|\u56fe\u7247)?|\u4fdd\u5b58(?:\u539f\u56fe|\u56fe\u7247)?/i.test(descriptor);
}

// \u65b0\u7248\u8c46\u5305\u56fe\u7247\u9884\u89c8\u9762\u677f\u9876\u90e8\u7684\u4e0b\u8f7d\u6309\u94ae\u6ca1\u6709 aria-label / title / \u6587\u6848 / testid\uff0c
// \u4e0a\u9762\u7684\u6587\u672c\u5339\u914d\u4e00\u4e2a\u90fd\u78b0\u4e0d\u5230\uff0c\u53ea\u80fd\u9760\u300c\u7bad\u5934\u6307\u5411\u6258\u76d8\u300d\u7684\u4e0b\u8f7d\u56fe\u6807\u6765\u8ba4\u3002
// \u524d\u7f00\u53d6\u81ea 2026-08 \u7ebf\u4e0a DOM\uff08svg 24x24\uff0cviewBox \u5185\u7b2c\u4e00\u6761 path\uff09\u3002
const DOUBAO_DOWNLOAD_ICON_PATH_PREFIX = "M20.375 14.85";

export function hasDoubaoDownloadIcon(element: Element): boolean {
  return [...element.querySelectorAll("svg path")].some(path =>
    (path.getAttribute("d") ?? "").trimStart().startsWith(DOUBAO_DOWNLOAD_ICON_PATH_PREFIX)
  );
}

// \u89c6\u9891\u5361\u7247 hover \u540e\u51fa\u73b0\u7684\u4e00\u6392\u64cd\u4f5c\u6309\u94ae\u540c\u6837\u6ca1\u6709\u4efb\u4f55\u6587\u5b57/aria\uff0c
// \u800c\u4e14\u56fe\u6807 path \u548c\u56fe\u7247\u9884\u89c8\u7684\u4e0b\u8f7d\u56fe\u6807\u4e0d\u662f\u540c\u4e00\u6761\uff0c\u6240\u4ee5\u5355\u72ec\u8bb0\u4e00\u4e2a\u524d\u7f00\u3002
// \u524d\u7f00\u53d6\u81ea 2026-08 \u7ebf\u4e0a DOM\uff08hover \u7ec4\u5185 28x28 \u7684 action \u5143\u7d20\uff09\u3002
const DOUBAO_VIDEO_DOWNLOAD_ICON_PATH_PREFIX = "M11.9922 1.99221";

export function hasDoubaoVideoDownloadIcon(element: Element): boolean {
  return [...element.querySelectorAll("svg path")].some(path =>
    (path.getAttribute("d") ?? "").trimStart().startsWith(DOUBAO_VIDEO_DOWNLOAD_ICON_PATH_PREFIX)
  );
}

// \u9884\u89c8\u6253\u5f00\u65f6\u624d\u4f1a\u51fa\u73b0\u7684\u4e00\u6392\u6807\u6ce8\u5de5\u5177\uff0c\u7528\u6765\u786e\u8ba4\u300c\u9884\u89c8\u786e\u5b9e\u5f00\u7740\u300d\u3002
// \u54c1\u724c\u84dd\u515c\u5e95\u903b\u8f91\u5fc5\u987b\u9760\u5b83\u628a\u8f93\u5165\u6846\u7684\u53d1\u9001\u6309\u94ae\u6392\u9664\u6389\u2014\u2014\u4e24\u8005\u540c\u8272\u3002
export const DOUBAO_PREVIEW_MARKER_SELECTOR = "[aria-label^='marker-tool']";
export const DOUBAO_BRAND_BLUE = "rgb(0, 102, 255)";

// 浏览器解不出来的图（豆包 Seedream 5.5 出的是 HEIC）会走 error 分支：
// complete 是 true，但 naturalWidth/naturalHeight 永远是 0。这种图点开预览
// 也渲染不出画面，预览里的下载按钮也就无从谈起，只能改走直取原始 URL。
export function isDecodableImage(image: {
  complete?: boolean;
  naturalWidth?: number;
  naturalHeight?: number;
}): boolean {
  return Boolean(image.complete) && Number(image.naturalWidth) > 0 && Number(image.naturalHeight) > 0;
}

// 在「预览浮层」内部挑下载按钮。候选项必须由调用方限定在预览浮层里：
// 整页搜下载图标会先撞上顶栏那个下载入口（y≈14），点下去什么都不发生，
// 最后表现成 "Timed out waiting for the download to start."。
export function pickDoubaoPreviewSaveButton<T extends HTMLElement>(
  candidates: readonly T[],
  options: {
    isVisible: (element: T) => boolean;
    backgroundColor: (element: T) => string;
  }
): T | null {
  const visible = candidates.filter(options.isVisible);

  // 优先认下载图标：新版预览面板的下载按钮只剩这个特征。取最内层的命中，
  // 否则包着整条工具条的祖先按钮会先于真正的按钮被 document order 选中。
  const iconHits = visible.filter(hasDoubaoDownloadIcon);
  const innermostIconHit = iconHits.find(element => !iconHits.some(other => other !== element && element.contains(other)));
  if (innermostIconHit) return innermostIconHit;

  // 老版 UI（以及其它带文案的下载入口）走文本匹配。
  const labelled = visible.find(isDoubaoDownloadControl);
  if (labelled) return labelled;

  // 图标再改一次也别整个流程报废：预览开着时，工具条里唯一的品牌蓝按钮就是下载。
  const blue = visible.filter(element => options.backgroundColor(element) === DOUBAO_BRAND_BLUE);
  return blue.length === 1 ? blue[0] : null;
}
