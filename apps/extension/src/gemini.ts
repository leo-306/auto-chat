export function findGeminiSendControl(root: ParentNode = document): HTMLElement | null {
  const legacy = root.querySelector<HTMLElement>("gem-icon-button.send-button:not([aria-disabled='true'])") ??
    root.querySelector<HTMLElement>("div[data-test-id='send-button-container']:not(.disabled) gem-icon-button.send-button") ??
    root.querySelector<HTMLElement>("gem-icon-button.send-button") ??
    root.querySelector<HTMLElement>("div[data-test-id='send-button-container']");
  if (legacy) return legacy;

  const buttons = [...root.querySelectorAll<HTMLElement>("button, [role='button']")];
  return buttons.find(button => {
    const label = `${button.getAttribute("aria-label") ?? ""} ${button.getAttribute("title") ?? ""} ${button.innerText ?? ""}`;
    const testId = `${button.getAttribute("data-testid") ?? ""} ${button.getAttribute("data-test-id") ?? ""}`;
    return (/send|submit|发送|提交/i.test(label) || /send/i.test(testId)) &&
      !/stop|cancel|mic|dictate|停止|麦克风/i.test(label);
  }) ?? null;
}

export function isGeminiSendDisabled(control: HTMLElement): boolean {
  return control.classList.contains("disabled") ||
    control.getAttribute("disabled") !== null ||
    control.getAttribute("aria-disabled") === "true" ||
    Boolean(control.querySelector('[aria-disabled="true"], [disabled]'));
}
