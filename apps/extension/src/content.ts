import { buildGeminiOutputPrompt, findLatestJobConversationScope } from "auto-chat-shared";
import type { AppConfig, ConversationTurnRole, Job, JobPlatform } from "auto-chat-shared";
import { findGeminiSendControl, isGeminiSendDisabled } from "./gemini.js";
import {
  isGeminiModelApplied,
  isGeminiModelTriggerLabel,
  isGeminiThinkingMenuItemLabel,
  matchGeminiModelOption,
  matchGeminiThinkingOption,
  readGeminiModel,
  readGeminiThinking
} from "./geminiModel.js";
import {
  isGeminiVideoModeChipLabel,
  isGeminiVideoPlaceholder,
  isGeminiVideoRatioApplied,
  isGeminiVideoReferenceButtonLabel,
  isGeminiVideoToolLabel,
  matchGeminiVideoRatioOption,
  readGeminiVideoRatio
} from "./geminiVideo.js";
import { answerGptImagePreferenceComparisons } from "./gptPreference.js";
import { findGptConversationTurns, gptConversationTurnRole } from "./gptConversation.js";
import { isJobScopedAssistantImage, pickLatestJobImages } from "./jobScope.js";
import {
  doubaoModelOptionName,
  doubaoModelTriggerName,
  readDoubaoImageModel,
  isDoubaoModelSelected,
  matchDoubaoModelOption,
  readDoubaoModel
} from "./doubaoModel.js";
import {
  DOUBAO_IMAGE_MODE_LABELS,
  DOUBAO_VIDEO_MODE_LABELS,
  doubaoElementMatchesMode,
  normalizeDoubaoModeLabel,
  isDoubaoNoImageToolReply,
  isDoubaoUserTurnText,
  doubaoContinueNudgePrompt,
  shouldNudgeDoubaoTextOnlyImageReply,
  shouldWakeDoubaoImageTab,
  DOUBAO_MODE_SETTLE_MS,
  DOUBAO_NO_IMAGE_TOOL_MAX_RETRY,
  DOUBAO_REFUSAL_NUDGE_MAX
} from "./doubaoMode.js";
import {
  DOUBAO_VIDEO_MAX_DURATION_SECONDS,
  DOUBAO_VIDEO_MIN_DURATION_SECONDS,
  isDoubaoAttachButtonLabel,
  isDoubaoAttachControlKey,
  isDoubaoVideoConfirmLabel,
  isDoubaoVideoParamsApplied,
  matchDoubaoVideoRatioOption,
  parseDoubaoVideoParamsTrigger,
  readDoubaoVideoDurationSeconds,
  readDoubaoVideoRatio
} from "./doubaoVideo.js";
import {
  hasGptUnavailableContentMessage,
  isGptConversationPath,
  normalizeGptConversationUrl,
  shouldReloadCapturedConversation
} from "./homeRedirectRecovery.js";
import {
  DOUBAO_BRAND_BLUE,
  DOUBAO_PREVIEW_MARKER_SELECTOR,
  hasDoubaoDownloadIcon,
  hasDoubaoVideoDownloadIcon,
  isDecodableImage,
  isDoubaoDownloadControl,
  pickDoubaoPreviewSaveButton
} from "./imageDownload.js";
import { hasGeneratingText, isGenerationStopControl } from "./inspect.js";
import {
  detectMediaBlock,
  hasExplicitGenerationError,
  MEDIA_BLOCK_MAX_TEXT_LENGTH,
  selectGptErrorRefresh,
  selectMonitorStallRecovery,
  selectStuckGptImageStopRecovery,
  shouldCompleteImageJob,
  shouldCompleteVideoJob,
  shouldClickDoubaoVideoConfirm,
  shouldFailCompletedImageJob,
  shouldGiveUpOnMediaBlock,
  shouldGiveUpOnMissingImages,
  shouldRetryGptImageGenerationInPage,
  shouldResubmitEmptyGptImage,
  shouldStopGptImageGeneration
} from "./monitor.js";
import {
  needsPostRefreshPromptCheck,
  selectPostRefreshPromptAction,
  shouldCheckEmptyAssistantRecovery,
  shouldMonitorWithoutSubmit,
  shouldRetryReloadWithoutJobTurn,
  waitForEmptyAssistantRecovery
} from "./recovery.js";
import type { EmptyAssistantRecoveryMode } from "./recovery.js";
import { waitForStableReadiness } from "./readiness.js";
import { submitPromptWithFallback } from "./submit.js";
import type {
  ContentScriptPingMessage,
  DebugInspectMessage,
  DebugInspectResult,
  GptExistingConversationRedirectCheckMessage,
  GptExistingConversationRedirectCheckResult,
  JobProgressMessage,
  JobTraceMessage,
  StartJobMessage
} from "./types.js";

let activeJob: Job | null = null;
let config: AppConfig | null = null;
let monitorAbort: AbortController | null = null;
const INTERRUPTED_TEXT_PATTERN = /Connection interrupted|Waiting for the complete answer|连接中断|等待完整回答/i;
const MONITOR_INTERVAL_MS = 5000;
const TEXT_DONE_STABLE_MS = 1000;
const IMAGE_DONE_STABLE_MS = 2000;
const VIDEO_DONE_STABLE_MS = 2000;
const GEMINI_SINGLE_IMAGE_DONE_STABLE_MS = 2000;
const EMPTY_GPT_IMAGE_RECOVERY_DELAY_MS = 10_000;
// Gemini can take longer than the generic stall threshold to render a
// single image, so its dedicated loop keeps a larger lower bound.
const GEMINI_IMAGE_STALL_MIN_MS = 480_000;
// background.ts 抓一次下载默认只等 30 秒。Gemini 的原图是几 MB 的整图，
// 慢网络下点完「下载原图」到真正落盘经常超过 30 秒，会被误判成
// "Timed out waiting for the download to start."，所以这里单独放宽。
const GEMINI_IMAGE_DOWNLOAD_CAPTURE_TIMEOUT_MS = 120_000;
const answeredGptImagePreferenceComparisons = new WeakSet<HTMLElement>();

type CollectedImage = {
  index: number;
  sourceId: string;
  dataUrl: string;
  contentType: string;
  byteLength: number;
  sha256: string;
  acquisition: "gpt_direct" | "gpt_share_sheet" | "gemini_download" | "doubao_download" | "element_url";
};

type CollectedVideo = {
  index: number;
  sourceId: string;
  dataUrl: string;
  contentType: string;
  byteLength: number;
  sha256: string;
  acquisition: "doubao_video_download" | "gemini_video_download";
};

type DownloadedVideo = { blob: Blob; acquisition: CollectedVideo["acquisition"] };

class RetryableJobError extends Error {}

// 在 chrome://extensions 里重新加载插件后，页面上那份老的 content script 并不会被卸载，
// 它还在跑自己的轮询；一旦碰到任何 chrome.* 调用就抛 "Extension context invalidated."，
// 在控制台堆成一片和业务无关的红色报错（新脚本会在下次注入时接手，老脚本已经无事可做）。
// 所以这里统一：检测到扩展上下文已失效就静默中止循环，并吃掉这一类未捕获的 rejection。
function isExtensionContextAlive(): boolean {
  return Boolean(chrome.runtime?.id);
}

function isExtensionContextInvalidated(error: unknown): boolean {
  return /Extension context invalidated|message port closed/i.test(String(error));
}

window.addEventListener("unhandledrejection", event => {
  if (!isExtensionContextInvalidated(event.reason)) return;
  event.preventDefault();
  monitorAbort?.abort();
});

function platformLabel(): string {
  if (activeJob?.platform === "gemini") return "Gemini";
  if (activeJob?.platform === "doubao") return "豆包";
  return "ChatGPT";
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  const typed = message as StartJobMessage | DebugInspectMessage | GptExistingConversationRedirectCheckMessage | ContentScriptPingMessage;
  if (typed.type === "PING_CONTENT_SCRIPT") {
    sendResponse({ ok: true });
    return false;
  }
  if (typed.type === "START_JOB") {
    const start = typed;
    void startJob(start.job, start.config, start.recoveryMode)
      .then(() => sendResponse({ ok: true }))
      .catch(async error => {
        await report(start.job.id, error instanceof RetryableJobError ? "failed_retryable" : "needs_manual", String(error));
        sendResponse({ ok: false, error: String(error) });
      });
    return true;
  }
  if (typed.type === "DEBUG_INSPECT") {
    void debugInspect(typed.jobId).then(sendResponse).catch(error => {
      sendResponse({ ok: false, error: String(error) });
    });
    return true;
  }
  if (typed.type === "CHECK_GPT_EXISTING_CONVERSATION_REDIRECT") {
    const result: GptExistingConversationRedirectCheckResult = {
      hasUnavailableContent: hasGptUnavailableContentMessage(document.body?.innerText ?? "")
    };
    sendResponse(result);
    return false;
  }
  return false;
});

async function startJob(
  job: Job,
  nextConfig: AppConfig,
  recoveryMode?: EmptyAssistantRecoveryMode
): Promise<void> {
  activeJob = job;
  config = nextConfig;
  monitorAbort?.abort();
  const controller = new AbortController();
  monitorAbort = controller;
  await traceJob(job.id, "content_start", {
    platform: job.platform,
    mode: job.mode,
    expectedImageCount: job.expectedImageCount,
    recoveryMode: recoveryMode ?? "initial",
    reloadOnly: isReloadOnly(job),
    resubmit: isResubmit(job)
  });

  if (isReloadOnly(job)) {
    const hasJobUserTurn = await waitForReloadConversation(job.id);
    if (shouldRetryReloadWithoutJobTurn({ reloadOnly: true, hasJobUserTurn })) {
      await report(
        job.id,
        "failed_retryable",
        `Reload-only recovery could not find the submitted user turn for JOB_ID ${job.id}. The prompt may not have been submitted. Run auto-chat retry ${job.id}; do not use auto-chat reload for this failure.`
      );
      return;
    }
  }
  const postRefreshPromptAction = selectPostRefreshPromptAction({
    recoveryMode,
    hasJobUserTurn: needsPostRefreshPromptCheck(recoveryMode)
      ? await waitForReloadConversation(job.id)
      : false
  });
  if (postRefreshPromptAction === "monitor") {
    await traceJob(job.id, "post_refresh_prompt_found", { recoveryMode });
    await report(job.id, "waiting_generation");
    void monitorJob(job, nextConfig, controller.signal, recoveryMode === "retry_after_refresh");
    return;
  }
  if (postRefreshPromptAction === "resubmit") {
    await traceJob(job.id, "post_refresh_prompt_missing", { recoveryMode });
  }
  const existing = findJobAssistant(job.id);
  const isGeminiMultiImage = job.platform === "gemini" && job.mode === "image" && job.expectedImageCount > 1;
  if (shouldMonitorWithoutSubmit({
    recoveryMode,
    reloadOnly: isReloadOnly(job),
    resubmit: isResubmit(job),
    hasExistingAssistant: Boolean(existing),
    isGeminiMultiImage
  })) {
    await traceJob(job.id, "monitor_only_selected", {
      recoveryMode: recoveryMode ?? "existing_conversation",
      hasExistingAssistant: Boolean(existing)
    });
    if (recoveryMode || isReloadOnly(job)) {
      await report(job.id, "waiting_generation");
    }
    void monitorJob(job, nextConfig, controller.signal, recoveryMode === "retry_after_refresh");
    return;
  }

  if (job.platform === "gemini" && job.mode === "image") {
    await traceJob(job.id, "gemini_image_flow_selected", {
      recoveryMode: recoveryMode ?? "initial",
      startFromFreshChat: Boolean(recoveryMode) && Boolean(existing)
    });
    // A restart triggered by recovery (stall/unexpected-reload) can land back
    // here mid-conversation, with a previous attempt's image still on the
    // page. runGeminiImageJob always starts counting from output 1 without
    // clearing the chat first, so without this the resubmitted first prompt
    // would land in the same conversation as the stale image instead of a
    // fresh one.
    void runGeminiImageJob(job, nextConfig, controller.signal, Boolean(recoveryMode) && Boolean(existing));
    return;
  }

  await report(job.id, "waiting_chat_ready");
  await waitForComposer();
  await waitForConversationPageReady(job);
  if (job.platform === "gpt") {
    if (recoveryMode === "resubmit_after_refresh") {
      // A refresh can reveal a late image or a real response. Only resend
      // when the stable page still has the exact empty-turn failure shape.
      const state = await inspectJob(job.id, job.platform);
      if (!shouldResubmitEmptyGptImage({
        platform: job.platform,
        mode: job.mode,
        sourceImageCount: job.sourceImages.length,
        assistantExists: state.assistantExists,
        assistantText: state.assistantText,
        loadedImageCount: state.loadedImages.length,
        isGenerating: state.isGenerating,
        composerInteractive: isComposerReadyForNextPrompt(),
        hasOnlyResponseActionMenu: hasOnlyResponseActionMenu(job.id)
      })) {
        await report(job.id, "waiting_generation");
        void monitorJob(job, nextConfig, controller.signal).finally(() => controller.abort());
        return;
      }
    }
    await report(job.id, "uploading");
    await uploadSources(job);
    await report(job.id, "sending_prompt");
    await fillPromptAndSendGpt(
      job,
      // 原会话里已经有这个 job 上一次的 user turn，isPromptSubmitted 会立刻返回 true，
      // 必须改成「数 user turn 有没有变多」才能确认这一次真的发出去了。
      recoveryMode === "resubmit_after_refresh" ||
      postRefreshPromptAction === "resubmit" ||
      isResubmit(job)
    );
  } else if (job.platform === "doubao") {
    // 视频模式的参考图要等切进「视频生成」之后再挂：切模式会重建输入框，
    // 提前上传的附件会被清掉。视频那条路在 fillPromptAndSendDoubao 里按人工顺序处理。
    if (job.sourceImages.length > 0 && job.mode !== "video") {
      await report(job.id, "uploading");
      await uploadSources(job);
      await waitForDoubaoUploadReady(job.id);
    }
    await report(job.id, "sending_prompt");
    await fillPromptAndSendDoubao(job);
  } else {
    await fillPromptPasteSourcesAndSendGemini(job, job.prompt);
  }
  await traceJob(job.id, "prompt_submitted", {
    platform: job.platform,
    mode: job.mode,
    recoveryMode: recoveryMode ?? "initial"
  });
  await report(job.id, "waiting_generation");
  void monitorJob(job, nextConfig, controller.signal).finally(() => controller.abort());
  if (shouldCheckEmptyAssistantRecovery(job.platform, job.mode)) {
    void recoverEmptyGptAssistant(job, controller);
  }
}

async function recoverEmptyGptAssistant(
  job: Job,
  controller: AbortController
): Promise<void> {
  try {
    const recoveryMode = await waitForEmptyAssistantRecovery({
      platform: job.platform,
      signal: controller.signal,
      inspect: async () => {
        const state = await inspectJob(job.id, job.platform);
        return {
          assistantExists: state.assistantExists,
          assistantText: state.assistantText,
          imageCount: state.loadedImages.length
        };
      }
    });
    if (!recoveryMode || controller.signal.aborted) return;

    controller.abort();
    await sendProgress({
      type: "JOB_PROGRESS",
      jobId: job.id,
      status: "stalled",
      recoveryMode,
      errorMessage: "GPT assistant remained empty 15 seconds after prompt submission."
    });
  } catch (error) {
    if (!controller.signal.aborted) await report(job.id, "failed_retryable", String(error));
  }
}

async function runGeminiImageJob(
  job: Job,
  appConfig: AppConfig,
  signal: AbortSignal,
  startFromFreshChat = false
): Promise<void> {
  const images: Array<{ index: number; sourceId: string; dataUrl: string; contentType: string }> = [];
  const total = Math.max(1, job.expectedImageCount);

  try {
    for (let outputIndex = 1; outputIndex <= total; outputIndex += 1) {
      if (signal.aborted) return;
      await traceJob(job.id, "gemini_image_turn_started", { outputIndex, total });
      if (outputIndex > 1 || startFromFreshChat) await startGeminiNewChat(appConfig);

      const prompt = total > 1
        ? buildGeminiOutputPrompt(job.prompt, outputIndex, geminiPrompts(job))
        : job.prompt;
      await report(job.id, "waiting_chat_ready");
      await waitForComposer();
      await waitForConversationPageReady(job, outputIndex === 1 && !startFromFreshChat && hasRecordedConversation(job));
      await fillPromptPasteSourcesAndSendGemini(job, prompt);
      await report(job.id, "waiting_generation");

      const image = await waitForGeminiSingleImage(job, appConfig, signal);
      images.push({ ...image, index: outputIndex - 1 });
      await traceJob(job.id, "gemini_image_turn_collected", { outputIndex, total });
      await sendProgress({ type: "JOB_PROGRESS", jobId: job.id, status: "maybe_done", images: [...images] });
    }

    await sendProgress({
      type: "JOB_PROGRESS",
      jobId: job.id,
      status: "done",
      images
    });
  } catch (error) {
    await traceJob(job.id, "gemini_image_flow_failed", { message: String(error) });
    await report(job.id, "failed_retryable", String(error));
  }
}

function geminiPrompts(job: Job): string[] | undefined {
  const value = job.metadata.geminiPrompts;
  if (!Array.isArray(value) || !value.every(item => typeof item === "string")) return undefined;
  return value;
}

function isReloadOnly(job: Job): boolean {
  return job.metadata.autoChatReloadOnly === true;
}

// retryJob 挂的标记：这一趟要在原会话里把提示词重新发一遍，而不是回去干等旧回复。
function isResubmit(job: Job): boolean {
  return job.metadata.autoChatResubmit === true;
}

async function waitForReloadConversation(jobId: string): Promise<boolean> {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const turn = findJobUserTurn(jobId);
    if (turn) {
      turn.scrollIntoView({ block: "center" });
      await sleep(500);
      return true;
    }
    window.scrollTo({ top: document.documentElement.scrollHeight, behavior: "auto" });
    await sleep(500);
  }
  return false;
}

async function waitForGeminiSingleImage(
  job: Job,
  appConfig: AppConfig,
  signal: AbortSignal
): Promise<{ index: number; sourceId: string; dataUrl: string; contentType: string }> {
  const startedAt = Date.now();
  let lastSignature = "";
  let lastChangedAt = Date.now();
  let maybeDoneAt = 0;
  let retriedInPage = false;

  while (!signal.aborted) {
    const state = await inspectJob(job.id, "gemini");
    if (state.signature !== lastSignature) {
      lastSignature = state.signature;
      lastChangedAt = Date.now();
      maybeDoneAt = 0;
    }

    if (state.hasError) {
      if (!retriedInPage) {
        retriedInPage = true;
        const retryButton = findJobScopeRetryButton(job.id, "gemini");
        if (retryButton) {
          retryButton.click();
          lastChangedAt = Date.now();
          maybeDoneAt = 0;
          await sleep(MONITOR_INTERVAL_MS);
          continue;
        }
      }
      throw new Error(state.errorText || "Gemini returned an error.");
    }
    if (state.isInterrupted) throw new Error(state.interruptedText || "Gemini response was interrupted.");
    if (Date.now() - startedAt > appConfig.hardTimeoutMs) throw new Error("Job exceeded hard timeout.");
    const stallTimeoutMs = Math.max(appConfig.stallTimeoutMs, GEMINI_IMAGE_STALL_MIN_MS);
    if (!state.isGenerating && Date.now() - lastChangedAt > stallTimeoutMs) {
      throw new Error("No visible progress before stall timeout.");
    }

    if (state.loadedImages.length >= 1 && !state.isGenerating) {
      if (!maybeDoneAt) {
        maybeDoneAt = Date.now();
        await sendProgress({ type: "JOB_PROGRESS", jobId: job.id, status: "maybe_done", signature: state.signature });
      }
      if (Date.now() - maybeDoneAt > GEMINI_SINGLE_IMAGE_DONE_STABLE_MS) {
        const [image] = await collectImages(state.loadedImages.slice(0, 1));
        if (!image) throw new Error("Gemini image was visible but could not be collected.");
        return image;
      }
    }

    await sleep(MONITOR_INTERVAL_MS);
  }

  throw new Error("Gemini job was aborted.");
}

async function startGeminiNewChat(appConfig: AppConfig): Promise<void> {
  const newChat = findVisibleElement<HTMLAnchorElement>('a[aria-label="New chat"], a[data-test-id="side-nav-sparkle-button"], a[href="/app"]');
  // Clicking "New chat" or reassigning location.href navigates the tab, which
  // background's chrome.tabs.onUpdated listener would otherwise treat as an
  // unexpected reload and re-trigger startJob mid-run, aborting this job's
  // in-flight AbortController. Mark the navigation as expected around it so
  // that recovery path is skipped for this self-initiated jump.
  await setExpectingNavigation(true);
  try {
    if (newChat) {
      newChat.click();
    } else if (!location.href.startsWith(appConfig.geminiUrl)) {
      location.href = appConfig.geminiUrl;
    } else {
      history.pushState(null, "", "/app");
      window.dispatchEvent(new PopStateEvent("popstate"));
    }
    await sleep(1500);
    await waitForComposer();
  } finally {
    await setExpectingNavigation(false);
  }
}

async function monitorJob(
  job: Job,
  appConfig: AppConfig,
  signal: AbortSignal,
  retryAfterRefresh = false
): Promise<void> {
  const startedAt = Date.now();
  let lastSignature = "";
  let lastChangedAt = Date.now();
  let maybeDoneAt = 0;
  let retriedInPage = false;
  let gptStopRequestedAt = 0;
  let capturedGptImages: CollectedImage[] | null = null;
  let noImageDoneAt = 0;
  let doubaoVideoConfirmClicks = 0;
  let tracedDoubaoVideoControls = false;
  let resubmittedEmptyGptImage = hasResubmittedEmptyGptImage(job.id);
  let doubaoNoImageToolResubmits = doubaoNoImageToolResubmitCount(job.id);
  let doubaoRefusalNudges = doubaoRefusalNudgeCount(job.id);
  let lastTraceSignature = "";
  let mediaBlockedAt = 0;
  let lastDoubaoWakeAt = 0;
  await traceJob(job.id, "monitor_started", {
    platform: job.platform,
    mode: job.mode,
    retryAfterRefresh,
    stallTimeoutMs: appConfig.stallTimeoutMs,
    hardTimeoutMs: appConfig.hardTimeoutMs
  });

  try {
    while (!signal.aborted) {
      // 插件被重新加载后这份脚本已经是孤儿，继续轮询只会刷报错。
      if (!isExtensionContextAlive()) return;
      if (job.platform === "gpt" && dismissRateLimitModal()) {
        await traceJob(job.id, "rate_limit_modal_detected", { platform: job.platform });
        await report(job.id, "rate_limited");
        return;
      }

      if (job.platform === "gpt" && job.mode === "image" && answerGptImagePreferences(job.id)) {
        await traceJob(job.id, "gpt_image_preference_answered", { platform: job.platform });
        lastChangedAt = Date.now();
        maybeDoneAt = 0;
        await sleep(1000);
        continue;
      }

      const state = await inspectJob(job.id, job.platform);
      if (state.signature !== lastSignature) {
        lastSignature = state.signature;
        lastChangedAt = Date.now();
        maybeDoneAt = 0;
        noImageDoneAt = 0;
      }
      if (state.signature !== lastTraceSignature) {
        lastTraceSignature = state.signature;
        await traceJob(job.id, "monitor_snapshot", monitorSnapshot(job, state));
      }

      const visibleEnoughImages = shouldCompleteImageJob({
        mode: job.mode,
        loadedImageCount: state.loadedImages.length,
        expectedImageCount: job.expectedImageCount
      });
      if (
        visibleEnoughImages &&
        !capturedGptImages &&
        job.platform === "gpt" &&
        state.isGenerating
      ) {
        // Stopping an in-progress GPT response can remove its assistant turn.
        // Fetch the assistant's completed image before requesting that stop.
        capturedGptImages = await collectImages(state.loadedImages.slice(0, job.expectedImageCount));
        await traceJob(job.id, "gpt_image_captured_before_stop", { imageCount: capturedGptImages.length });
      }
      const enoughImages = visibleEnoughImages || capturedGptImages !== null;
      // ChatGPT can render a complete image turn while retaining a stale
      // error banner for the preceding user turn. The scoped images are the
      // authoritative result, so finish collecting them before error UI.
      if (enoughImages) {
        await traceJob(job.id, "expected_images_detected", monitorSnapshot(job, state));
        if (!gptStopRequestedAt && shouldStopGptImageGeneration({
          platform: job.platform,
          isGenerating: state.isGenerating,
          imageJobComplete: enoughImages
        })) {
          // Record the request even if ChatGPT has already replaced its active
          // stop control with a disabled spinner. That state must settle within
          // four seconds; otherwise the next prompt cannot be submitted.
          stopActiveGptGeneration();
          gptStopRequestedAt = Date.now();
          await traceJob(job.id, "gpt_stop_requested_after_image", monitorSnapshot(job, state));
          maybeDoneAt = 0;
          await sleep(500);
          continue;
        }
        const stuckStopRecovery = selectStuckGptImageStopRecovery({
          platform: job.platform,
          imageJobComplete: enoughImages,
          isGenerating: state.isGenerating,
          stopRequestedAt: gptStopRequestedAt,
          now: Date.now()
        });
        if (stuckStopRecovery) {
          await traceJob(job.id, "monitor_recovery_selected", {
            ...monitorSnapshot(job, state),
            reason: stuckStopRecovery.errorMessage,
            recoveryMode: stuckStopRecovery.recoveryMode
          });
          await sendProgress({
            type: "JOB_PROGRESS",
            jobId: job.id,
            status: "stalled",
            recoveryMode: stuckStopRecovery.recoveryMode,
            errorMessage: stuckStopRecovery.errorMessage
          });
          return;
        }
        if (gptStopRequestedAt && state.isGenerating) {
          await sleep(500);
          continue;
        }
        if (!maybeDoneAt) {
          maybeDoneAt = Date.now();
          await sendProgress({ type: "JOB_PROGRESS", jobId: job.id, status: "maybe_done", signature: state.signature });
        }
        if (Date.now() - maybeDoneAt > IMAGE_DONE_STABLE_MS) {
          await traceJob(job.id, "image_collection_started", monitorSnapshot(job, state));
          const picked = job.platform === "doubao"
            ? pickLatestJobImages(state.loadedImages, job.expectedImageCount)
            : state.loadedImages.slice(0, job.expectedImageCount);
          if (job.platform === "doubao") {
            await traceJob(job.id, "doubao_images_picked", {
              candidates: state.loadedImages.map(image => imageKey(image).split("/").pop()?.slice(0, 20)),
              picked: picked.map(image => imageKey(image).split("/").pop()?.slice(0, 20))
            });
          }
          await sendProgress({
            type: "JOB_PROGRESS",
            jobId: job.id,
            status: "done",
            signature: state.signature,
            images: capturedGptImages ?? await collectImages(picked)
          });
          return;
        }
        await sleep(MONITOR_INTERVAL_MS);
        continue;
      }

      // 豆包视频可能要求二次确认：助手先回一段授权声明和一个「确认生成 →」按钮，
      // 不点它页面就一直停在这里，直到被当成停滞。
      if (job.platform === "doubao" && job.mode === "video") {
        const confirmButton = findDoubaoVideoConfirmButton(job.id);
        if (!confirmButton && !tracedDoubaoVideoControls && state.assistantExists) {
          tracedDoubaoVideoControls = true;
          await traceJob(job.id, "doubao_video_scope_controls", { controls: describeJobScopeControls(job.id) });
        }
        if (shouldClickDoubaoVideoConfirm({
          platform: job.platform,
          mode: job.mode,
          hasConfirmButton: Boolean(confirmButton),
          loadedVideoCount: state.loadedVideos.length,
          confirmClickCount: doubaoVideoConfirmClicks
        })) {
          doubaoVideoConfirmClicks += 1;
          clickDoubaoControl(confirmButton!);
          await traceJob(job.id, "doubao_video_confirm_clicked", {
            ...monitorSnapshot(job, state),
            confirmClickCount: doubaoVideoConfirmClicks
          });
          lastChangedAt = Date.now();
          maybeDoneAt = 0;
          await sleep(MONITOR_INTERVAL_MS);
          continue;
        }
      }

      // 豆包视频：卡片一出现就算生成完成（此时 isGenerating 往往已经是 false，
      // 因为「视频生成已提交」那条回复早就结束了），稳定 2 秒后再走下载。
      if (shouldCompleteVideoJob({ mode: job.mode, loadedVideoCount: state.loadedVideos.length })) {
        if (!maybeDoneAt) {
          maybeDoneAt = Date.now();
          await sendProgress({ type: "JOB_PROGRESS", jobId: job.id, status: "maybe_done", signature: state.signature });
        }
        if (Date.now() - maybeDoneAt > VIDEO_DONE_STABLE_MS) {
          await traceJob(job.id, "video_collection_started", monitorSnapshot(job, state));
          await sendProgress({
            type: "JOB_PROGRESS",
            jobId: job.id,
            status: "done",
            signature: state.signature,
            videos: await collectVideos(state.loadedVideos.slice(0, 1))
          });
          return;
        }
        await sleep(MONITOR_INTERVAL_MS);
        continue;
      }

      // ChatGPT can show a transient error banner while the response below it
      // still says "Thinking / Generating a more detailed image" and exposes
      // the stop control. That is active work, not a failed generation: keep
      // this tab and monitor until the platform stops generating.
      if (state.isGenerating) {
        const renderStallRecovery = selectMonitorStallRecovery({
          platform: job.platform,
          mode: job.mode,
          isGenerating: state.isGenerating,
          idleMs: Date.now() - lastChangedAt,
          stallTimeoutMs: appConfig.stallTimeoutMs
        });
        if (renderStallRecovery) {
          await traceJob(job.id, "monitor_recovery_selected", {
            ...monitorSnapshot(job, state),
            reason: renderStallRecovery.errorMessage,
            recoveryMode: renderStallRecovery.recoveryMode
          });
          await sendProgress({
            type: "JOB_PROGRESS",
            jobId: job.id,
            status: "stalled",
            recoveryMode: renderStallRecovery.recoveryMode,
            errorMessage: renderStallRecovery.errorMessage
          });
          return;
        }
        await sleep(MONITOR_INTERVAL_MS);
        continue;
      }

      // 目标是图片/视频，模型却只回了一段「不会有产出」的文字并结束回答
      // （「我无法制作这类视频」「已达到请求上限」）：再等只会等到停滞或硬超时，
      // 直接收工并把原文当失败原因带回去。上限类按可重试上报，拒绝类交人工。
      // 豆包生图任务在还有「重选生图入口 + 继续追问」次数时，refusal 类文字回复
      // 往往是首次没真正进入生图模式导致的，不提前判 needs_manual，放给下面重切入口继续。
      const rawMediaBlock = detectMediaBlock({
        mode: job.mode,
        assistantExists: state.assistantExists,
        assistantText: state.assistantText,
        isGenerating: state.isGenerating,
        loadedImageCount: state.loadedImages.length,
        loadedVideoCount: state.loadedVideos.length
      });
      const mediaBlock = (
        job.platform === "doubao" &&
        job.mode === "image" &&
        rawMediaBlock === "refusal" &&
        doubaoRefusalNudges < DOUBAO_REFUSAL_NUDGE_MAX
      ) ? null : rawMediaBlock;
      if (mediaBlock) {
        const blockText = state.assistantText.replace(/\s+/g, " ").trim().slice(0, MEDIA_BLOCK_MAX_TEXT_LENGTH);
        if (!mediaBlockedAt) {
          mediaBlockedAt = Date.now();
          await traceJob(job.id, "media_block_detected", {
            ...monitorSnapshot(job, state),
            blockKind: mediaBlock,
            blockText
          });
        }
        if (shouldGiveUpOnMediaBlock({ blockedAt: mediaBlockedAt, now: Date.now() })) {
          if (mediaBlock === "capacity") {
            await report(job.id, "failed_retryable", `平台暂时无法接单：${blockText}`);
          } else {
            await report(job.id, "needs_manual", `模型拒绝生成：${blockText}`);
          }
          return;
        }
        await sleep(MONITOR_INTERVAL_MS);
        continue;
      }
      mediaBlockedAt = 0;

      if (state.hasError) {
        await traceJob(job.id, "explicit_error_detected", monitorSnapshot(job, state));
        const retryButton = job.platform === "gpt" && job.mode === "image"
          ? findJobScopeRetryButton(job.id, job.platform)
          : null;
        if (shouldRetryGptImageGenerationInPage({
          platform: job.platform,
          mode: job.mode,
          errorText: state.errorText,
          retriedInPage,
          hasRetryButton: Boolean(retryButton)
        })) {
          retriedInPage = true;
          await traceJob(job.id, "gpt_retry_button_clicked", {
            errorText: state.errorText.slice(0, 200)
          });
          retryButton!.click();
          lastChangedAt = Date.now();
          maybeDoneAt = 0;
          await sleep(MONITOR_INTERVAL_MS);
          continue;
        }
        const errorRecovery = retryAfterRefresh ? null : selectGptErrorRefresh({
          platform: job.platform,
          refreshCount: job.refreshCount,
          maxRefreshPerJob: appConfig.maxRefreshPerJob
        });
        if (errorRecovery) {
          await traceJob(job.id, "monitor_recovery_selected", {
            ...monitorSnapshot(job, state),
            reason: errorRecovery.errorMessage,
            recoveryMode: errorRecovery.recoveryMode
          });
          await sendProgress({
            type: "JOB_PROGRESS",
            jobId: job.id,
            status: "stalled",
            recoveryMode: errorRecovery.recoveryMode,
            errorMessage: errorRecovery.errorMessage
          });
          return;
        }
        if ((job.platform === "gpt" || job.platform === "gemini") && !retriedInPage) {
          retriedInPage = true;
          const retryButton = findJobScopeRetryButton(job.id, job.platform);
          if (retryButton) {
            retryButton.click();
            lastChangedAt = Date.now();
            maybeDoneAt = 0;
            await sleep(MONITOR_INTERVAL_MS);
            continue;
          }
        }
        await report(job.id, "failed_retryable", state.errorText);
        return;
      }

      if (state.isInterrupted) {
        await traceJob(job.id, "interrupted_response_detected", monitorSnapshot(job, state));
        await report(job.id, "stalled", state.interruptedText || "Connection interrupted while waiting for the complete answer.");
        return;
      }

      if (shouldFailCompletedImageJob({
        platform: job.platform,
        mode: job.mode,
        assistantExists: state.assistantExists,
        assistantText: state.assistantText,
        loadedImageCount: state.loadedImages.length,
        isGenerating: state.isGenerating
      })) {
        // 豆包把图片请求当成了普通对话，或生图通道临时不可用。不刷新、不等冷却：
        // 当场把「图片生成」重新点一次、模型重选一次，再把提示词发一遍。
        if (
          doubaoNoImageToolResubmits < DOUBAO_NO_IMAGE_TOOL_MAX_RETRY &&
          isDoubaoNoImageToolReply(job.platform, state.assistantText)
        ) {
          doubaoNoImageToolResubmits = markDoubaoNoImageToolResubmitted(job.id);
          await traceJob(job.id, "monitor_recovery_selected", {
            ...monitorSnapshot(job, state),
            reason: "豆包把图片请求当成了普通对话或生图通道暂时不可用，原地重切图片模式后重发",
            attempt: doubaoNoImageToolResubmits,
            recoveryMode: "retry_in_place"
          });
          try {
            await report(job.id, "sending_prompt");
            await retryDoubaoImageInPlace(job);
            lastChangedAt = Date.now();
            maybeDoneAt = 0;
            noImageDoneAt = 0;
            await sleep(MONITOR_INTERVAL_MS);
            continue;
          } catch (error) {
            await traceJob(job.id, "doubao_in_place_retry_failed", {
              attempt: doubaoNoImageToolResubmits,
              reason: error instanceof Error ? error.message : String(error)
            });
          }
        }
        if (!noImageDoneAt) {
          noImageDoneAt = Date.now();
          await sendProgress({
            type: "JOB_PROGRESS",
            jobId: job.id,
            status: "maybe_done",
            signature: state.signature
          });
        }

        // 豆包网页端改版后，首次进图片模式发送文案经常只回一整段纯文字（不限于道歉词）。
        // 只要在生图任务里 AI 已经回复结束、内容是纯文字且一张图都没有，稳定后就重新点一次
        // 生图入口并补发一条「继续生图」提示词，把对话切回真正的生图通道。
        if (shouldNudgeDoubaoTextOnlyImageReply({
          platform: job.platform,
          mode: job.mode,
          assistantText: state.assistantText,
          loadedImageCount: state.loadedImages.length,
          isGenerating: state.isGenerating,
          nudgeCount: doubaoRefusalNudges,
          completedWithoutImagesAt: noImageDoneAt,
          now: Date.now()
        })) {
          doubaoRefusalNudges = markDoubaoRefusalNudged(job.id);
          const reason = state.assistantText.replace(/\s+/g, " ").trim().slice(0, MEDIA_BLOCK_MAX_TEXT_LENGTH);
          await traceJob(job.id, "monitor_recovery_selected", {
            ...monitorSnapshot(job, state),
            reason: "豆包生图任务回复结束但内容为纯文字，重新选择生图入口并发送继续提示词",
            replyText: reason,
            attempt: doubaoRefusalNudges,
            maxAttempts: DOUBAO_REFUSAL_NUDGE_MAX,
            recoveryMode: "retry_with_nudge"
          });
          try {
            await report(job.id, "sending_prompt");
            await nudgeDoubaoContinue(job);
            lastChangedAt = Date.now();
            maybeDoneAt = 0;
            noImageDoneAt = 0;
            await sleep(MONITOR_INTERVAL_MS);
            continue;
          } catch (error) {
            await traceJob(job.id, "doubao_refusal_nudge_failed", {
              attempt: doubaoRefusalNudges,
              reason: error instanceof Error ? error.message : String(error)
            });
          }
        }

        if (shouldGiveUpOnMissingImages({
          platform: job.platform,
          completedWithoutImagesAt: noImageDoneAt,
          now: Date.now()
        })) {
          // 把回复原文带回去：ChatGPT 撞额度、豆包吞图，都靠这段文字区分。
          const replyText = state.assistantText.replace(/\s+/g, " ").trim().slice(0, MEDIA_BLOCK_MAX_TEXT_LENGTH);
          const errorMessage = replyText
            ? `回复已结束但未检测到生成图片：${replyText}`
            : "回复已结束但未检测到生成图片。";
          await traceJob(job.id, "image_missing_after_completed_response", {
            ...monitorSnapshot(job, state),
            waitedMs: Date.now() - noImageDoneAt,
            reason: errorMessage
          });
          await report(job.id, "failed_retryable", errorMessage);
          return;
        }
        await sleep(MONITOR_INTERVAL_MS);
        continue;
      }

      if (
        !resubmittedEmptyGptImage &&
        Date.now() - lastChangedAt >= EMPTY_GPT_IMAGE_RECOVERY_DELAY_MS &&
        shouldResubmitEmptyGptImage({
          platform: job.platform,
          mode: job.mode,
          sourceImageCount: job.sourceImages.length,
          assistantExists: state.assistantExists,
          assistantText: state.assistantText,
          loadedImageCount: state.loadedImages.length,
          isGenerating: state.isGenerating,
          composerInteractive: isComposerReadyForNextPrompt(),
          hasOnlyResponseActionMenu: hasOnlyResponseActionMenu(job.id)
        })
      ) {
        resubmittedEmptyGptImage = true;
        markEmptyGptImageResubmitted(job.id);
        await traceJob(job.id, "monitor_recovery_selected", {
          ...monitorSnapshot(job, state),
          reason: "GPT returned an empty image response.",
          recoveryMode: "resubmit_after_refresh"
        });
        await sendProgress({
          type: "JOB_PROGRESS",
          jobId: job.id,
          status: "stalled",
          recoveryMode: "resubmit_after_refresh",
          errorMessage: "GPT returned an empty image response; refreshing the conversation before one resubmission."
        });
        return;
      }

      if (Date.now() - startedAt > appConfig.hardTimeoutMs) {
        await traceJob(job.id, "hard_timeout", monitorSnapshot(job, state));
        await report(job.id, "needs_manual", "Job exceeded hard timeout.");
        return;
      }

      const now = Date.now();
      const idleMs = now - lastChangedAt;
      if (shouldWakeDoubaoImageTab({
        platform: job.platform,
        mode: job.mode,
        loadedImageCount: state.loadedImages.length,
        expectedImageCount: job.expectedImageCount,
        isGenerating: state.isGenerating,
        idleMs,
        lastWakeAt: lastDoubaoWakeAt,
        now
      })) {
        lastDoubaoWakeAt = now;
        await activateWorkerTab(job.id);
        scrollDoubaoConversationToBottom();
        await traceJob(job.id, "doubao_image_tab_woken", {
          idleMs,
          visibilityState: document.visibilityState,
          loadedImageCount: state.loadedImages.length,
          pageImageCount: state.pageImages.length
        });
      }

      const stallRecovery = selectMonitorStallRecovery({
        platform: job.platform,
        mode: job.mode,
        isGenerating: state.isGenerating,
        idleMs,
        stallTimeoutMs: appConfig.stallTimeoutMs
      });
      if (stallRecovery) {
        await traceJob(job.id, "monitor_recovery_selected", {
          ...monitorSnapshot(job, state),
          reason: stallRecovery.errorMessage,
          recoveryMode: stallRecovery.recoveryMode
        });
        await sendProgress({
          type: "JOB_PROGRESS",
          jobId: job.id,
          status: "stalled",
          recoveryMode: stallRecovery.recoveryMode,
          errorMessage: stallRecovery.errorMessage
        });
        return;
      }

      if (job.mode === "text" && state.assistantText.trim() && !state.isGenerating) {
        if (!maybeDoneAt) {
          maybeDoneAt = Date.now();
          await sendProgress({ type: "JOB_PROGRESS", jobId: job.id, status: "maybe_done", signature: state.signature });
        }
        if (Date.now() - maybeDoneAt > TEXT_DONE_STABLE_MS) {
          await sendProgress({
            type: "JOB_PROGRESS",
            jobId: job.id,
            status: "done",
            signature: state.signature,
            text: await collectTextResponse(job.id, state.assistantText)
          });
          return;
        }
      }

      await sleep(MONITOR_INTERVAL_MS);
    }
  } catch (error) {
    await traceJob(job.id, "monitor_failed", { message: String(error) });
    await report(job.id, "failed_retryable", String(error));
  }
}

function answerGptImagePreferences(jobId: string): boolean {
  const assistant = findJobAssistant(jobId);
  if (!assistant) return false;
  return answerGptImagePreferenceComparisons(assistant, answeredGptImagePreferenceComparisons);
}

async function inspectJob(jobId: string, platform?: JobPlatform): Promise<{
  assistantExists: boolean;
  hasError: boolean;
  errorText: string;
  isInterrupted: boolean;
  interruptedText: string;
  isGenerating: boolean;
  assistantText: string;
  loadedImages: HTMLImageElement[];
  scopedImages: HTMLImageElement[];
  pageImages: HTMLImageElement[];
  loadedVideos: HTMLElement[];
  signature: string;
}> {
  const assistant = findJobAssistant(jobId);
  const scopedImages = findJobScopedImages(jobId);
  const pageImages = findLoadedImages(document);
  // 豆包视频卡片挂在「视频生成好了」那条独立的助手消息里，不一定是 scope.assistant，
  // 所以按整段任务范围找，而不是只在 assistant 元素里找。
  const loadedVideos = platform === "doubao" || platform === "gemini"
    ? findJobScopedVideoCards(jobId, platform)
    : [];
  if (!assistant) {
    const text = document.body.innerText;
    const jobText = findJobScopeText(jobId);
    const hasError = hasExplicitGenerationError(jobText);
    const isInterrupted = INTERRUPTED_TEXT_PATTERN.test(jobText);
    return {
      assistantExists: false,
      hasError,
      errorText: hasError ? jobText.slice(0, 500) : "",
      isInterrupted,
      interruptedText: isInterrupted ? jobText.slice(0, 500) : "",
      isGenerating: hasGeneratingText(text) || hasActiveGenerationControl(),
      assistantText: "",
      loadedImages: scopedImages,
      scopedImages,
      pageImages,
      loadedVideos,
      signature: `no-assistant:${text.length}:${scopedImages.length}:${pageImages.length}:${loadedVideos.length}`
    };
  }

  const text = assistant.innerText || "";
  const jobText = findJobScopeText(jobId);
  const hasError = hasExplicitGenerationError(`${text}\n${jobText}`);
  const isInterrupted = INTERRUPTED_TEXT_PATTERN.test(`${text}\n${jobText}`);
  const isGenerating =
    hasGeneratingText(text) ||
    Boolean(assistant.querySelector('[aria-busy="true"], [data-testid*="loading"], .animate-pulse, [class*="dot-flashing"], [class*="loading-container"]')) ||
    Boolean(assistant.querySelector('[data-streaming="true"]')) ||
    hasActiveGenerationControl();
  const assistantImages = findGeneratedImagesInOrder(assistant).filter(image => !isNonFirstDualResponseChoice(image));
  const loadedImages = uniqueImages([...assistantImages, ...scopedImages]);
  return {
    assistantExists: true,
    hasError,
    errorText: hasError ? text.slice(0, 500) : "",
    isInterrupted,
    interruptedText: isInterrupted ? jobText.slice(0, 500) : "",
    isGenerating,
    assistantText: extractAssistantText(assistant),
    loadedImages,
    scopedImages,
    pageImages,
    loadedVideos,
    signature: `${text.length}:${loadedImages.length}:${scopedImages.length}:${pageImages.length}:${loadedVideos.length}:${isGenerating}:${assistant.querySelectorAll("button,a").length}`
  };
}

async function debugInspect(jobId?: string): Promise<DebugInspectResult> {
  const resolvedJobId = jobId ?? activeJob?.id ?? findLatestJobId();
  const pageJobId = findLatestJobId();
  if (!resolvedJobId) {
    return {
      ok: true,
      jobId: null,
      pageJobId,
      url: location.href,
      hasJobAssistant: false,
      hasError: false,
      isInterrupted: false,
      isGenerating: hasGeneratingText(document.body.innerText),
      loadedImages: findLoadedImages(document).length,
      scopedImages: 0,
      pageImages: findLoadedImages(document).length,
      loadedVideos: 0,
      expectedImages: activeJob?.expectedImageCount ?? null,
      signature: `no-job:${document.body.innerText.length}`
    };
  }

  const state = await inspectJob(resolvedJobId, activeJob?.platform);
  return {
    ok: true,
    jobId: resolvedJobId,
    pageJobId,
    url: location.href,
    hasJobAssistant: state.assistantExists,
    hasError: state.hasError,
    isInterrupted: state.isInterrupted,
    isGenerating: state.isGenerating,
    loadedImages: state.loadedImages.length,
    scopedImages: state.scopedImages.length,
    pageImages: state.pageImages.length,
    loadedVideos: state.loadedVideos.length,
    expectedImages: activeJob?.id === resolvedJobId ? activeJob.expectedImageCount : null,
    signature: state.signature,
    errorText: state.errorText
  };
}

function findLatestJobId(): string | null {
  const matches = findConversationTurns().filter(isUserTurn)
    .map(node => (node.innerText || "").match(/JOB_ID:\s*([^\s]+)/)?.[1])
    .filter((value): value is string => Boolean(value));
  return matches.at(-1) ?? null;
}

function findJobAssistant(jobId: string): HTMLElement | null {
  return findJobConversationScope(jobId)?.assistant ?? null;
}

function countJobUserTurns(jobId: string): number {
  return findConversationTurns()
    .filter(isUserTurn)
    .filter(turn => (turn.innerText || "").includes(`JOB_ID: ${jobId}`))
    .length;
}

// 重发次数存在 sessionStorage：刷新页面后同一 tab 还认得到，避免无限重发。
function doubaoNoImageToolResubmitKey(jobId: string): string {
  return `auto-chat:doubao-no-image-tool-resubmit:${jobId}`;
}

function doubaoNoImageToolResubmitCount(jobId: string): number {
  return Number(sessionStorage.getItem(doubaoNoImageToolResubmitKey(jobId)) ?? "0") || 0;
}

function markDoubaoNoImageToolResubmitted(jobId: string): number {
  const next = doubaoNoImageToolResubmitCount(jobId) + 1;
  sessionStorage.setItem(doubaoNoImageToolResubmitKey(jobId), String(next));
  return next;
}

// 追问次数同样记在 sessionStorage：刷新后同一个 tab 仍认得到，避免无限追问。
function doubaoRefusalNudgeKey(jobId: string): string {
  return `auto-chat:doubao-refusal-nudge:${jobId}`;
}

function doubaoRefusalNudgeCount(jobId: string): number {
  return Number(sessionStorage.getItem(doubaoRefusalNudgeKey(jobId)) ?? "0") || 0;
}

function markDoubaoRefusalNudged(jobId: string): number {
  const next = doubaoRefusalNudgeCount(jobId) + 1;
  sessionStorage.setItem(doubaoRefusalNudgeKey(jobId), String(next));
  return next;
}

function emptyGptImageResubmitKey(jobId: string): string {
  return `auto-chat:empty-gpt-image-resubmit:${jobId}`;
}

function hasResubmittedEmptyGptImage(jobId: string): boolean {
  return sessionStorage.getItem(emptyGptImageResubmitKey(jobId)) === "1";
}

function markEmptyGptImageResubmitted(jobId: string): void {
  sessionStorage.setItem(emptyGptImageResubmitKey(jobId), "1");
}

// 只认「落在本 job 的 assistant 消息里」的图。旧版按 DOM 位置判断，豆包复用标签页
// 连跑时会把上一张图的卡片/预览残片算进来（详见 jobScope.ts 的注释）。
function findJobScopedImages(jobId: string): HTMLImageElement[] {
  const turns = findConversationTurns();
  const scope = findLatestJobConversationScope(
    turns.map(turn => ({ role: conversationTurnRole(turn), text: turn.innerText || "" })),
    jobId
  );
  traceScopeCandidates(jobId, turns, scope);
  if (!scope) return [];

  return findLoadedImages(document).filter(image => {
    const ownerIndex = turns.findIndex(turn => turn.contains(image));
    return isJobScopedAssistantImage({
      ownerIndex: ownerIndex === -1 ? null : ownerIndex,
      ownerRole: ownerIndex === -1 ? null : conversationTurnRole(turns[ownerIndex]!),
      userIndex: scope.userIndex,
      nextUserIndex: scope.nextUserIndex
    });
  });
}

// 豆包改 DOM 结构时，「这张图到底属于哪条消息」会静默判错，只表现为采到旧图。
// 每 3 秒记一次候选图与 turn 归属，事后能直接看出错在哪一环。
let lastScopeTraceAt = 0;
function traceScopeCandidates(
  jobId: string,
  turns: HTMLElement[],
  scope: { userIndex: number; assistantIndex: number | null; nextUserIndex: number | null } | null
): void {
  if (!activeJob || activeJob.id !== jobId) return;
  const now = Date.now();
  if (now - lastScopeTraceAt < 3000) return;
  lastScopeTraceAt = now;
  const images = findLoadedImages(document);
  void traceJob(jobId, "doubao_scope_candidates", {
    turnCount: turns.length,
    userIndex: scope?.userIndex ?? null,
    assistantIndex: scope?.assistantIndex ?? null,
    nextUserIndex: scope?.nextUserIndex ?? null,
    turnTexts: turns.slice(-4).map(turn => (turn.innerText || "").replace(/\s+/g, " ").slice(0, 28)),
    images: images.slice(0, 8).map(image => {
      const ownerIndex = turns.findIndex(turn => turn.contains(image));
      return {
        sid: imageKey(image).split("/").pop()?.slice(0, 20) ?? null,
        ownerIndex: ownerIndex === -1 ? null : ownerIndex,
        ownerRole: ownerIndex === -1 ? null : conversationTurnRole(turns[ownerIndex]!),
        width: image.naturalWidth
      };
    })
  });
}

function findJobScopeText(jobId: string): string {
  const scope = findJobConversationScope(jobId);
  if (!scope) return "";

  const turns = findConversationTurns();
  const scopedTurns = turns.filter(node =>
    (node === scope.user || isAfter(node, scope.user)) &&
    (!scope.nextUser || node === scope.nextUser || isBefore(node, scope.nextUser)) &&
    node !== scope.nextUser
  );

  return scopedTurns.map(node => node.innerText || "").join("\n");
}

function dismissRateLimitModal(): boolean {
  const modal = document.getElementById("modal-conversation-history-rate-limit");
  if (!modal || !isVisible(modal)) return false;

  const dismissButton = [...modal.querySelectorAll<HTMLButtonElement>("button")]
    .find(button => isVisible(button) && /got it/i.test(button.innerText));
  dismissButton?.click();
  return true;
}

function findJobScopeRetryButton(jobId: string, platform?: JobPlatform): HTMLElement | null {
  const scope = findJobConversationScope(jobId);
  if (!scope) return null;

  // Gemini's retry control isn't always a plain <button> — e.g. its
  // gem-icon-button custom element wraps one — so this must match the same
  // broader selector the reference implementation uses, not just "button".
  const buttons = [...document.querySelectorAll<HTMLElement>("button,[role='button'],gem-icon-button")].filter(button =>
    isAfter(button, scope.user) && (!scope.nextUser || isBefore(button, scope.nextUser))
  );
  // Gemini's own regenerate control is always labeled "Redo", not
  // "retry"/"regenerate"/重试 like the error-recovery retry prompts on
  // other platforms — e.g. after the user (or the page itself) stops a
  // response mid-generation, the only way back is this "Redo" button, and
  // its aria-label never varies by locale. Scoped to Gemini only since
  // "redo" is common enough English wording that GPT/豆包 could plausibly
  // use it for something unrelated (e.g. an actual undo/redo control).
  const retryPattern = platform === "gemini"
    ? /retry|try again|regenerate|redo|重试|重新生成/i
    : /retry|try again|regenerate|重试|重新生成/i;
  const byLabel = buttons.find(button => {
    const label = `${button.innerText ?? ""} ${button.getAttribute("aria-label") ?? ""} ${button.title ?? ""}`;
    return isVisible(button) && retryPattern.test(label);
  });
  if (byLabel) return byLabel;

  // ChatGPT's guardrail-refusal turn reuses the "Switch model" button slot (no
  // matching aria-label) to render the retry icon, so fall back to position:
  // the button right after "Copy response"/"Share" inside the actions group.
  const actionsGroup = buttons.find(button => button.getAttribute("aria-label") === "Share")
    ?.closest('[aria-label="Response actions"]');
  if (!actionsGroup) return null;
  const groupButtons = [...actionsGroup.querySelectorAll<HTMLButtonElement>("button")].filter(isVisible);
  const shareIndex = groupButtons.findIndex(button => button.getAttribute("aria-label") === "Share");
  return shareIndex >= 0 ? groupButtons[shareIndex + 1] ?? null : null;
}

// 二次确认按钮就渲染在本次任务那条助手回复里，所以按会话作用域筛选，
// 避免点到历史消息里同样文案的按钮。豆包这个「确认生成 →」不一定是 <button>，
// 实测也可能是带 cursor:pointer 的 div，所以按文案找最内层的可点击元素，
// 再回退到它最近的 button/role=button 祖先。
function findDoubaoVideoConfirmButton(jobId: string): HTMLElement | null {
  const scope = findJobConversationScope(jobId);
  if (!scope) return null;

  const matches = [...document.querySelectorAll<HTMLElement>("button,[role='button'],a,div,span")].filter(element =>
    isAfter(element, scope.user) &&
    (!scope.nextUser || isBefore(element, scope.nextUser)) &&
    isPresentInLayout(element) &&
    isLikelyClickable(element) &&
    isDoubaoVideoConfirmLabel(elementLabel(element))
  );
  const innermost = matches.filter(element => !matches.some(other => other !== element && element.contains(other)));
  const target = innermost[innermost.length - 1] ?? null;
  return target?.closest<HTMLElement>("button,[role='button']") ?? target;
}

function isLikelyClickable(element: HTMLElement): boolean {
  if (element.tagName === "BUTTON" || element.tagName === "A") return true;
  if (element.getAttribute("role") === "button") return true;
  return getComputedStyle(element).cursor === "pointer";
}

function elementLabel(element: HTMLElement): string {
  return `${element.innerText ?? ""} ${element.getAttribute("aria-label") ?? ""}`.replace(/\s+/g, " ").trim();
}

// 豆包的回复里会插各种平台按钮（二次确认、追问建议…），文案和结构都在变。
// 没找到确认按钮时把这条回复里的可点击元素记一遍，便于事后对照 trace 排查。
function describeJobScopeControls(jobId: string): string[] {
  const scope = findJobConversationScope(jobId);
  if (!scope) return [];

  const candidates = scope.assistant
    ? [...scope.assistant.querySelectorAll<HTMLElement>("*")]
    : [...document.querySelectorAll<HTMLElement>("button,[role='button'],a")].filter(element =>
      isAfter(element, scope.user) && (!scope.nextUser || isBefore(element, scope.nextUser)));
  const clickable = candidates.filter(element => isPresentInLayout(element) && isLikelyClickable(element));
  return clickable
    .filter(element => !clickable.some(other => other !== element && element.contains(other)))
    .slice(0, 24)
    .map(element => `${element.tagName.toLowerCase()}:${elementLabel(element).slice(0, 40)}`);
}

function findJobConversationScope(jobId: string): { user: HTMLElement; assistant: HTMLElement | null; nextUser: HTMLElement | null } | null {
  const turns = findConversationTurns();
  const scope = findLatestJobConversationScope(turns.map(turn => ({
    role: conversationTurnRole(turn),
    text: turn.innerText || ""
  })), jobId);
  if (!scope) return null;

  return {
    user: turns[scope.userIndex]!,
    assistant: scope.assistantIndex === null ? null : turns[scope.assistantIndex]!,
    nextUser: scope.nextUserIndex === null ? null : turns[scope.nextUserIndex]!
  };
}

function conversationTurnRole(node: HTMLElement): ConversationTurnRole {
  if (isUserTurn(node)) return "user";
  if (isAssistantTurn(node)) return "assistant";
  return "other";
}

function findLoadedImages(root: ParentNode): HTMLImageElement[] {
  return uniqueImages([...findGeneratedImagesInOrder(root), ...findGeneratedImageElements(root)])
    .filter(image => !isNonFirstDualResponseChoice(image));
}

function findGeneratedImagesInOrder(root: ParentNode): HTMLImageElement[] {
  const cards = [...root.querySelectorAll<HTMLElement>(
    ".group\\/imagegen-image, [id^='image-'], generated-image, single-image, [data-testid='image-media-container']"
  )];
  const images = cards
    .map(card => findGeneratedImageElements(card)[0])
    .filter((image): image is HTMLImageElement => Boolean(image));
  return uniqueImages(images);
}

// When Gemini runs an A/B response-quality comparison, dual-model-response
// renders two full candidate answers side by side, each with its own
// generated image. Without a human picking a winner, only the first
// candidate (Choice A) is treated as this turn's actual output — the second
// candidate's image must not be counted or collected alongside it.
function isNonFirstDualResponseChoice(image: HTMLImageElement): boolean {
  const dualResponse = image.closest("dual-model-response");
  if (!dualResponse) return false;
  const panel = image.closest("response-selection-panel");
  if (!panel) return false;
  const panels = dualResponse.querySelectorAll("response-selection-panel");
  return panels[0] !== panel;
}

function findGeneratedImageElements(root: ParentNode): HTMLImageElement[] {
  return [...root.querySelectorAll("img")]
    .filter(img => {
      const src = img.currentSrc || img.src;
      const attrWidth = Number(img.getAttribute("width") ?? 0);
      const attrHeight = Number(img.getAttribute("height") ?? 0);
      const width = img.naturalWidth || attrWidth || img.width;
      const height = img.naturalHeight || attrHeight || img.height;
      const largeEnough = width > 100 && height > 100;
      const hasEstuarySource = /\/backend-api\/estuary\/content/i.test(src);
      const hasGeminiBlob = /^blob:https:\/\/gemini\.google\.com\//i.test(src);
      const hasDoubaoGenSource = /imagex-sign\.byteimg\.com\/.*rc_gen_image/i.test(src);
      const hasGeneratedAlt = /Generated image/i.test(img.alt);
      const hasGeminiGeneratedAlt = /AI generated/i.test(img.alt);
      const isDecorative = /gstatic\.com\/lamda\/images\/gemini|googleusercontent\.com\/a\//i.test(src);
      const inGeneratedContainer = Boolean(
        img.closest(".group\\/imagegen-image, [id^='image-'], generated-image, single-image, [data-testid='image-media-container']")
      );
      return Boolean(src) && !isDecorative &&
        (hasEstuarySource || hasGeminiBlob || hasDoubaoGenSource || inGeneratedContainer || ((hasGeneratedAlt || hasGeminiGeneratedAlt) && largeEnough));
    });
}

function monitorSnapshot(
  job: Pick<Job, "platform" | "mode" | "expectedImageCount">,
  state: Awaited<ReturnType<typeof inspectJob>>
): Record<string, unknown> {
  return {
    platform: job.platform,
    mode: job.mode,
    expectedImageCount: job.expectedImageCount,
    assistantExists: state.assistantExists,
    loadedImageCount: state.loadedImages.length,
    scopedImageCount: state.scopedImages.length,
    pageImageCount: state.pageImages.length,
    loadedVideoCount: state.loadedVideos.length,
    isGenerating: state.isGenerating,
    hasError: state.hasError,
    errorText: state.errorText || null,
    isInterrupted: state.isInterrupted,
    interruptedText: state.interruptedText || null,
    assistantTextLength: state.assistantText.length,
    signature: state.signature,
    // 豆包出图卡住时页面往往只在 toast/dialog 里说原因，抓一小段原文便于事后定位。
    ...(job.platform === "doubao"
      ? {
        pageTail: (document.body?.innerText ?? "").replace(/\s+/g, " ").slice(-300),
        dialogs: [...document.querySelectorAll<HTMLElement>("[role='dialog']")]
          .filter(isVisible)
          .map(element => (element.innerText ?? "").replace(/\s+/g, " ").slice(0, 200))
      }
      : {})
  };
}

function extractAssistantText(assistant: HTMLElement): string {
  const content = assistant.cloneNode(true) as HTMLElement;
  content.querySelectorAll('[aria-label="Response actions"], h4.sr-only, button, [role="button"]')
    .forEach(control => control.remove());
  const message = content.querySelector<HTMLElement>("[data-message-author-role='assistant']");
  const geminiMessage = content.querySelector<HTMLElement>("message-content .markdown, .model-response-text .markdown");
  const markdown = message?.querySelector<HTMLElement>(".markdown") ?? geminiMessage;
  return (
    (markdown ? serializeRichText(markdown) : "") ||
    message?.innerText ||
    content.innerText ||
    ""
  ).trim();
}

function serializeRichText(root: HTMLElement): string {
  return [...root.childNodes]
    .map(node => serializeBlock(node))
    .filter(Boolean)
    .join("\n\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function serializeBlock(node: Node, listIndex?: number): string {
  if (node.nodeType === Node.TEXT_NODE) return normalizeInline(node.textContent ?? "");
  if (!(node instanceof HTMLElement)) return "";

  const tag = node.tagName.toLowerCase();
  if (tag === "br") return "\n";
  if (tag === "pre") return serializeCodeBlock(node);
  if (/^h[1-6]$/.test(tag)) return `${"#".repeat(Number(tag[1]))} ${serializeInlineChildren(node)}`.trim();
  if (tag === "blockquote") {
    return serializeRichText(node)
      .split("\n")
      .map(line => line ? `> ${line}` : ">")
      .join("\n");
  }
  if (tag === "ul" || tag === "ol") return serializeList(node, tag === "ol");
  if (tag === "li") {
    const marker = listIndex === undefined ? "-" : `${listIndex}.`;
    return `${marker} ${serializeInlineChildren(node)}`.trim();
  }
  if (tag === "table") return serializeTable(node);
  if (tag === "p") return serializeInlineChildren(node);

  return isBlockElement(node) ? serializeRichText(node) : serializeInlineNode(node);
}

function serializeList(list: HTMLElement, ordered: boolean): string {
  return [...list.children]
    .filter((child): child is HTMLElement => child instanceof HTMLElement && child.tagName.toLowerCase() === "li")
    .map((item, index) => serializeBlock(item, ordered ? index + 1 : undefined))
    .filter(Boolean)
    .join("\n");
}

function serializeCodeBlock(pre: HTMLElement): string {
  const code = pre.querySelector<HTMLElement>("code");
  const text = (code?.innerText || pre.innerText || "").replace(/\n+$/g, "");
  return `\`\`\`\n${text}\n\`\`\``;
}

function serializeTable(table: HTMLElement): string {
  const rows = [...table.querySelectorAll("tr")]
    .map(row => [...row.children].map(cell => normalizeInline((cell as HTMLElement).innerText || "")).join(" | "))
    .filter(Boolean);
  return rows.join("\n");
}

function serializeInlineChildren(element: HTMLElement): string {
  return [...element.childNodes].map(serializeInlineNode).join("").replace(/[ \t]+\n/g, "\n").trim();
}

function serializeInlineNode(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) return normalizeInline(node.textContent ?? "");
  if (!(node instanceof HTMLElement)) return "";

  const tag = node.tagName.toLowerCase();
  if (tag === "br") return "\n";
  if (tag === "code" && node.closest("pre") === null) return `\`${node.innerText.trim()}\``;
  if (tag === "a") {
    const text = serializeInlineChildren(node) || node.innerText.trim();
    const href = node.getAttribute("href");
    return href && text && href !== text ? `${text} (${href})` : text;
  }
  if (tag === "ul" || tag === "ol" || tag === "pre" || tag === "table" || isBlockElement(node)) {
    return `\n${serializeBlock(node)}\n`;
  }
  return serializeInlineChildren(node);
}

function isBlockElement(element: HTMLElement): boolean {
  return /^(article|aside|div|figure|figcaption|footer|header|main|nav|section)$/.test(element.tagName.toLowerCase());
}

function normalizeInline(text: string): string {
  return text.replace(/\s+/g, " ");
}

async function collectTextResponse(jobId: string, fallbackText: string): Promise<string> {
  const assistant = findJobAssistant(jobId);
  if (!assistant) throw new Error("Assistant response was not found.");
  const copyButton = findCopyResponseButton(assistant);
  if (copyButton) {
    copyButton.click();
    await sleep(300);

    for (let attempt = 0; attempt < 10; attempt += 1) {
      const text = await readClipboardText();
      if (text?.trim() && !isAutoChatClipboardText(text)) return text;
      await sleep(200);
    }
  }

  if (fallbackText.trim()) return fallbackText;
  throw new Error(copyButton ? "Copy response produced empty clipboard text." : "Copy response button was not found.");
}

function isAutoChatClipboardText(text: string): boolean {
  return /^auto-chat(?:\s|$)/i.test(text.trim());
}

async function readClipboardText(): Promise<string | null> {
  try {
    return await navigator.clipboard.readText();
  } catch {
    return null;
  }
}

function findCopyResponseButton(assistant: HTMLElement): HTMLButtonElement | null {
  const buttons = [...assistant.querySelectorAll<HTMLButtonElement>("button")];
  return buttons.find(button =>
    button.getAttribute("data-testid") === "copy-turn-action-button"
  ) ?? buttons.find(button => {
    const label = `${button.innerText} ${button.ariaLabel ?? ""} ${button.title ?? ""}`;
    return /copy response/i.test(label) && !/copy image|copy prompt/i.test(label);
  }) ?? findDoubaoCopyButton(assistant);
}

function findDoubaoCopyButton(assistant: HTMLElement): HTMLButtonElement | null {
  if (!assistant.hasAttribute("data-message-id")) return null;
  return assistant.parentElement?.querySelector<HTMLButtonElement>('[class*="message-action-bar"] button:first-child') ?? null;
}

function uniqueImages(images: HTMLImageElement[]): HTMLImageElement[] {
  const seen = new Set<string>();
  const unique: HTMLImageElement[] = [];
  for (const image of images) {
    const key = imageKey(image);
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(image);
  }
  return unique;
}

function imageKey(image: HTMLImageElement): string {
  const src = image.currentSrc || image.src;
  try {
    const url = new URL(src, location.href);
    return url.searchParams.get("id") ?? src;
  } catch {
    return src;
  }
}

function findJobUserTurn(jobId: string): HTMLElement | null {
  return findJobConversationScope(jobId)?.user ?? null;
}

function findConversationTurns(): HTMLElement[] {
  const sectionTurns = [...document.querySelectorAll<HTMLElement>("section[data-turn]")];
  if (sectionTurns.length > 0) return sectionTurns;
  const gptTurns = findGptConversationTurns(document);
  if (gptTurns.length > 0) return gptTurns;
  // dual-model-response appears in place of model-response when Gemini runs
  // an A/B response-quality comparison ("Which response is more helpful?"),
  // rendering two full candidate answers (each with its own image) side by
  // side instead of one.
  const geminiTurns = [...document.querySelectorAll<HTMLElement>(
    "user-query, model-response, dual-model-response, section[data-test-id='user-query'], section[data-test-id='model-response'], section[data-test-id='dual-model-response']"
  )];
  if (geminiTurns.length > 0) return geminiTurns;
  // 纯出图的那条助手消息没有任何文字，只挂一张生成图。早先按 innerText 过滤，
  // 这条消息会被当成空行丢掉，于是「本次任务的 assistant turn」不存在——图片明明
  // 已经画好，countJobUserTurns 之后的 scope 也认得 user turn，但 assistant 永远
  // 是 null，采不到图。所以文字为空但确实挂着生成图的行走廊一并保留。
  const doubaoTurns = [...document.querySelectorAll<HTMLElement>("[data-message-id]")]
    .filter(row => (row.innerText || "").trim() || findGeneratedImageElements(row).length > 0);
  if (doubaoTurns.length > 0) return doubaoTurns;
  return [...document.querySelectorAll<HTMLElement>("[data-message-author-role]")];
}

function isUserTurn(node: HTMLElement): boolean {
  const isDoubaoReceive = node.getAttribute("data-testid") === "receive_message" ||
    Boolean(node.querySelector('[data-testid="receive_message"]'));
  const isDoubaoSend = node.getAttribute("data-testid") === "send_message" ||
    Boolean(node.querySelector('[data-testid="send_message"]'));
  return gptConversationTurnRole(node) === "user" ||
    node.getAttribute("data-turn") === "user" ||
    node.getAttribute("data-message-author-role") === "user" ||
    node.getAttribute("data-test-id") === "user-query" ||
    node.tagName.toLowerCase() === "user-query" ||
    Boolean(node.querySelector("[data-message-author-role='user']")) ||
    (node.hasAttribute("data-message-id") && !isDoubaoReceive && (isDoubaoSend || isDoubaoUserTurnText(node.innerText || "")));
}

function isAssistantTurn(node: HTMLElement): boolean {
  return gptConversationTurnRole(node) === "assistant" ||
    node.getAttribute("data-turn") === "assistant" ||
    node.getAttribute("data-message-author-role") === "assistant" ||
    node.getAttribute("data-test-id") === "model-response" ||
    node.getAttribute("data-test-id") === "dual-model-response" ||
    node.tagName.toLowerCase() === "model-response" ||
    node.tagName.toLowerCase() === "dual-model-response" ||
    Boolean(node.querySelector("[data-message-author-role='assistant'], .agent-turn")) ||
    (node.hasAttribute("data-message-id") && !isUserTurn(node));
}

function isAfter(node: Node, reference: Node): boolean {
  return Boolean(reference.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_FOLLOWING);
}

function isBefore(node: Node, reference: Node): boolean {
  return Boolean(reference.compareDocumentPosition(node) & Node.DOCUMENT_POSITION_PRECEDING);
}

async function waitForComposer(): Promise<void> {
  for (let attempt = 0; attempt < 120; attempt += 1) {
    if (findComposer()) return;
    await sleep(500);
  }
  throw new Error(`${platformLabel()} composer was not found.`);
}

async function waitForConversationPageReady(
  job: Job,
  requireConversationContent = hasRecordedConversation(job)
): Promise<void> {
  const readiness = await waitForStableReadiness({
    inspect: () => {
      const composer = findComposer();
      return document.readyState === "complete" &&
        Boolean(composer && isComposerInteractive(composer)) &&
        (!requireConversationContent || findConversationTurns().length > 0);
    },
    sleep
  });
  if (readiness === "timeout") {
    throw new RetryableJobError(`${platformLabel()} conversation did not become stable before prompt submission.`);
  }
}

function hasRecordedConversation(job: Job): boolean {
  return Boolean(job.conversationUrl || job.parentJobId);
}

function isComposerInteractive(composer: HTMLElement | HTMLTextAreaElement): boolean {
  if (!composer.isConnected || !isVisible(composer)) return false;
  if (composer.getAttribute("aria-disabled") === "true" || composer.getAttribute("aria-busy") === "true") return false;
  if (composer instanceof HTMLTextAreaElement) return !composer.disabled && !composer.readOnly;
  return composer.getAttribute("contenteditable") !== "false";
}

function isComposerReadyForNextPrompt(): boolean {
  const composer = findComposer();
  return Boolean(composer && isComposerInteractive(composer));
}

async function uploadSources(job: Job): Promise<void> {
  if (job.sourceImages.length === 0) return;
  let input = document.querySelector<HTMLInputElement>('input[type="file"]');
  if (!input && job.platform === "gemini") {
    findUploadMenuButton()?.click();
    await sleep(500);
    input = document.querySelector<HTMLInputElement>('input[type="file"]');
  }
  if (!input && job.platform === "doubao") {
    for (let attempt = 0; attempt < 10 && !input; attempt += 1) {
      await sleep(300);
      input = document.querySelector<HTMLInputElement>('input[type="file"]');
    }
    // 聊天模式下 input 一直在，走不到这里；视频生成模式重建了输入框，
    // 就得先点一下「+」把 input 挂出来。
    if (!input) {
      const attach = findDoubaoAttachButton();
      await traceJob(job.id, "doubao_attach_button_lookup", {
        mode: job.mode,
        found: Boolean(attach),
        attachLabel: attach ? elementLabel(attach).slice(0, 40) : null,
        actionbarControls: describeDoubaoActionbarControls()
      });
      if (attach) {
        clickDoubaoControl(attach);
        input = await waitUntilTruthy(
          () => document.querySelector<HTMLInputElement>('input[type="file"]'),
          5_000
        );
      }
    }
  }
  if (!input) throw new Error("File input was not found.");
  const files = await Promise.all(job.sourceImages.map((source, index) => sourceToFile(source, index)));
  const transfer = new DataTransfer();
  for (const file of files) transfer.items.add(file);
  input.files = transfer.files;
  input.dispatchEvent(new Event("change", { bubbles: true }));
  await sleep(1500);
}

async function pasteGeminiSources(job: Job, composer: HTMLElement | HTMLTextAreaElement): Promise<void> {
  if (job.sourceImages.length === 0) return;
  const files = await Promise.all(job.sourceImages.map((source, index) => sourceToFile(source, index)));
  const transfer = new DataTransfer();
  for (const file of files) transfer.items.add(file);
  const event = new ClipboardEvent("paste", {
    bubbles: true,
    cancelable: true,
    clipboardData: transfer
  });
  composer.focus();
  composer.dispatchEvent(event);
  await sleep(500);
}

async function fillPromptAndSendGpt(job: Job, requireNewUserTurn = false): Promise<void> {
  const { prompt } = job;
  const isNewConversation = !hasRecordedConversation(job);
  const capture = isNewConversation ? startGptConversationUrlCapture() : null;
  const existingUserTurnCount = requireNewUserTurn ? countJobUserTurns(job.id) : 0;

  try {
    const composer = fillPrompt(prompt);
    await sleep(300);
    const sendButton = findSendButton();
    if (await submitPromptWithFallback({
      composer,
      sendButton,
      getSendButton: findSendButton,
      isSubmitted: async () => requireNewUserTurn
        ? countJobUserTurns(job.id) > existingUserTurnCount
        : isPromptSubmitted(prompt),
      onWaitingForSubmitReady: () => report(job.id, "waiting_upload_ready"),
      sleep
    })) return;

    const capturedUrl = capture?.getUrl() ?? null;
    if (shouldReloadCapturedConversation({ capturedUrl, currentPathname: location.pathname })) {
      location.href = capturedUrl as string;
      if (await waitForReloadConversation(job.id)) return;
    }

    throw new RetryableJobError(`Prompt was filled but no submitted ${platformLabel()} user turn appeared.`);
  } finally {
    capture?.stop();
  }
}

function startGptConversationUrlCapture(): { getUrl: () => string | null; stop: () => void } {
  let capturedUrl: string | null = null;
  const capture = () => {
    const normalizedUrl = normalizeGptConversationUrl(location.href);
    if (!capturedUrl && normalizedUrl && isGptConversationPath(location.pathname)) capturedUrl = normalizedUrl;
  };

  const originalPushState = history.pushState.bind(history);
  const originalReplaceState = history.replaceState.bind(history);
  history.pushState = ((...args: Parameters<History["pushState"]>) => {
    originalPushState(...args);
    capture();
  }) as History["pushState"];
  history.replaceState = ((...args: Parameters<History["replaceState"]>) => {
    originalReplaceState(...args);
    capture();
  }) as History["replaceState"];

  let stopped = false;
  return {
    getUrl: () => {
      capture();
      return capturedUrl;
    },
    stop: () => {
      if (stopped) return;
      stopped = true;
      history.pushState = originalPushState;
      history.replaceState = originalReplaceState;
    }
  };
}

async function fillPromptAndSendDoubao(job: Job): Promise<void> {
  const { prompt } = job;
  const isNewConversation = !hasRecordedConversation(job);
  const capture = isNewConversation ? startGptConversationUrlCapture() : null;

  try {
    if (job.mode === "image") {
      const enteredByClick = await enterDoubaoImageMode();
      await traceJob(job.id, "doubao_image_composer", await buildDoubaoComposerSnapshot("image_job_start"));
      // 没配模型就按默认的 Seedream 5.5 走，不再沿用页面上次选中的那个。
      // 刚点进图片模式时触发按钮上的「Seedream 5.5」只是记忆值，会话模型还没落定，
      // 直接发会被文本模型接走（回「没有图像生成工具」），所以这时强制重选一次。
      await selectDoubaoModel(readDoubaoImageModel(job.metadata), DOUBAO_MODEL_TRIGGER_SELECTOR, job.id, {
        force: enteredByClick
      });
    }

    if (job.mode === "video") {
      await enterDoubaoVideoMode();
      // 顺序照人工来：先挂参考图，再挑模型和比例/时长。
      // 反过来的话，附件把比例锁成「自动」这类情况会让先设好的参数被悄悄改掉，
      // 而现在这个顺序下参数回读断言就能直接把它暴露成报错。
      if (job.sourceImages.length > 0) {
        await uploadDoubaoVideoReferences(job);
        await report(job.id, "sending_prompt");
      }
      const model = readDoubaoModel(job.metadata);
      if (model) await selectDoubaoModel(model, DOUBAO_VIDEO_MODEL_TRIGGER_SELECTOR, job.id);
      await applyDoubaoVideoParams(job);
    }

    const composer = fillPrompt(prompt);
    await sleep(300);
    const sendButton = findDoubaoSendButton();
    if (await submitPromptWithFallback({
      composer,
      sendButton,
      getSendButton: findDoubaoSendButton,
      isSubmitted: () => isPromptSubmitted(prompt),
      onWaitingForSubmitReady: () => report(job.id, "waiting_upload_ready"),
      sleep
    })) return;

    const capturedUrl = capture?.getUrl() ?? null;
    if (shouldReloadCapturedConversation({ capturedUrl, currentPathname: location.pathname })) {
      location.href = capturedUrl as string;
      if (await waitForReloadConversation(job.id)) return;
    }

    await probeDoubaoComposer("submit_timeout");
    throw new RetryableJobError("Prompt was filled but no submitted 豆包 user turn appeared.");
  } finally {
    capture?.stop();
  }
}

// 豆包回「没有可用的图像生成工具」时，不用等：把「图片生成」重新点一次、
// 模型重选一次，再把同一条提示词发一遍，就能真正落到图片模式（实测）。
async function retryDoubaoImageInPlace(job: Job): Promise<void> {
  await enterDoubaoImageMode({ force: true });
  await selectDoubaoModel(readDoubaoImageModel(job.metadata), DOUBAO_MODEL_TRIGGER_SELECTOR, job.id, {
    force: true
  });
  const userTurnsBefore = countJobUserTurns(job.id);
  const composer = fillPrompt(job.prompt);
  await sleep(300);
  await submitPromptWithFallback({
    composer,
    sendButton: findDoubaoSendButton(),
    getSendButton: findDoubaoSendButton,
    // 会话里已经有上一轮的同一条提示词，只能靠「user turn 变多了」确认这次真的发出去了。
    isSubmitted: async () => countJobUserTurns(job.id) > userTurnsBefore,
    onWaitingForSubmitReady: () => report(job.id, "waiting_upload_ready"),
    sleep
  });
}

// 豆包生图任务回复结束但只输出纯文字时，按改版后的实际行为重新点一次「图片生成」入口、
// 确认目标生图模型，再发一条带 JOB_ID 的继续提示词让它接着出图。
// 追问文案本身带 JOB_ID：既让这一轮成为新的 scope 锚点（否则采不到图），
// 也正好用 countJobUserTurns 判断这次到底发出去了没有。
async function nudgeDoubaoContinue(job: Job): Promise<void> {
  await enterDoubaoImageMode({ force: true });
  try {
    await selectDoubaoModel(readDoubaoImageModel(job.metadata), DOUBAO_MODEL_TRIGGER_SELECTOR, job.id);
  } catch (error) {
    await traceJob(job.id, "doubao_nudge_model_select_skipped", {
      reason: error instanceof Error ? error.message : String(error)
    });
  }

  const prompt = doubaoContinueNudgePrompt(job.id);
  const userTurnsBefore = countJobUserTurns(job.id);
  const composer = fillPrompt(prompt);
  await sleep(300);
  await submitPromptWithFallback({
    composer,
    sendButton: findDoubaoSendButton(),
    getSendButton: findDoubaoSendButton,
    isSubmitted: async () => countJobUserTurns(job.id) > userTurnsBefore,
    onWaitingForSubmitReady: () => report(job.id, "waiting_upload_ready"),
    sleep
  });
}

async function enterDoubaoImageMode(options: { force?: boolean } = {}): Promise<boolean> {
  // force：豆包把上一轮当普通对话处理时，即使 UI 上仍在图片模式也要重新点一次，
  // 让会话模式重新落定（实测原地重做即可，不需要等冷却）。
  if (!options.force && isDoubaoImageModeActive()) return false;

  const button = await waitForDoubaoToolbarButton(DOUBAO_IMAGE_MODE_LABELS, options.force ? 2_000 : 5_000);
  if (!button) {
    // 已经在图片模式里、入口因为模式切换而收起了，就只重选模型。
    if (options.force && isDoubaoImageModeActive()) return false;
    await probeDoubaoComposer("image_mode_button_missing");
    throw new Error(`豆包「${DOUBAO_IMAGE_MODE_LABELS[0]}」按钮未找到。`);
  }
  const chipsBefore = describeDoubaoModeChips();
  // 新版入口是 chip，React 只认冒泡到容器上的指针事件，统一走 clickDoubaoControl。
  const entry = `${button.tagName.toLowerCase()}|${(button.textContent ?? "").replace(/\s+/g, "").slice(0, 12)}`;
  clickDoubaoControl(button);

  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (isDoubaoImageModeActive()) {
      if (activeJob) {
        await traceJob(activeJob.id, "doubao_image_mode_entered", { entry, waitedMs: attempt * 300 });
      }
      // 新版点「图片生成」先只切本地视觉（placeholder、比例面板立刻变），
      // 会话类型要等路由落定；紧接着发提示词会被当普通对话处理，
      // 模型回一句「没有可直接调用的图像生成工具」。这里留出落定时间。
      await sleep(DOUBAO_MODE_SETTLE_MS);
      if (activeJob) {
        await traceJob(activeJob.id, "doubao_mode_chips", {
          phase: "after_settle",
          before: chipsBefore,
          after: describeDoubaoModeChips()
        });
      }
      return true;
    }
    await sleep(300);
  }
  await probeDoubaoComposer("image_mode_not_activated");
  throw new Error("点击「图像生成」后未能进入图片生成模式。");
}

// 页面里可能同时挂着多份输入框（对话 / 图片 / 视频各一个，隐藏的那几个仍在 DOM 里）。
// 只读文档序第一个 [data-placeholder] 会把隐藏的图片输入框当成「已进入图片模式」，
// 于是跳过点模式的步骤，直接拿文本模型去发图片提示词，模型只会回一句「没有图像生成工具」。
// 2026-12 豆包改版后就是这样挂的：必须以「可见」为准。
function doubaoVisiblePlaceholders(): string[] {
  return [...document.querySelectorAll<HTMLElement>("[data-placeholder]")]
    .filter(isPresentInLayout)
    .map(element => element.getAttribute("data-placeholder") ?? "");
}

function isDoubaoImageModeActive(): boolean {
  return doubaoVisiblePlaceholders().includes("描述你想要的图片");
}

async function enterDoubaoVideoMode(): Promise<void> {
  if (isDoubaoVideoModeActive()) return;

  const button = await waitForDoubaoToolbarButton(DOUBAO_VIDEO_MODE_LABELS);
  if (!button) throw new Error(`豆包「${DOUBAO_VIDEO_MODE_LABELS[0]}」按钮未找到。`);
  button.click();

  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (isDoubaoVideoModeActive()) return;
    await sleep(300);
  }
  throw new Error("点击「视频生成」后未能进入视频生成模式。");
}

function isDoubaoVideoModeActive(): boolean {
  return doubaoVisiblePlaceholders().includes("描述你想要的视频");
}

// 豆包 actionbar 上的控件是 radix dropdown，data-* 属性比 class 稳定得多。
const DOUBAO_MODEL_TRIGGER_SELECTOR = "[data-input-engine-actionbar-control-key='model']";
// 视频模式的模型下拉是另一个 control-key，菜单结构和图片模式完全一致。
const DOUBAO_VIDEO_MODEL_TRIGGER_SELECTOR = "[data-input-engine-actionbar-control-key='video-model']";
const DOUBAO_VIDEO_PARAMS_TRIGGER_SELECTOR =
  "[data-input-engine-actionbar-render-entry-key='video-generation-params-panel']";
const DOUBAO_VIDEO_PARAMS_PANEL_SELECTOR =
  "[data-slot='dropdown-menu-content'][data-creation-params-panel-id]";
const DOUBAO_MENU_SELECTOR = "[role='menu'][data-slot='dropdown-menu-content']";
const DOUBAO_MENU_ITEM_SELECTOR = "[role='menuitem'][data-slot='dropdown-menu-item']";
const DOUBAO_VIDEO_SLIDER_THUMB_SELECTOR = "[data-slot='slider-thumb'][role='slider']";

// 选模型紧接着就是设参数，而切模型会重建这个面板：新面板挂上时旧的空壳还在 DOM 里留一拍，
// 两个节点都能通过 isPresentInLayout。document.querySelector 拿的是文档序第一个，正好是空壳——
// 2026-09-02 一单就死在这儿：比例用捕获到的 panel 选中成功，时长却在空面板里找不到滑块。
// 所以统一按「里面真有想要的东西」来挑，取最后一个（新挂上的那个），并且每次都重新取。
function findDoubaoVideoParamsPanel(requiredChildSelector: string): HTMLElement | null {
  const panels = presentDoubaoVideoParamsPanels().filter(panel => panel.querySelector(requiredChildSelector));
  return panels[panels.length - 1] ?? null;
}

function presentDoubaoVideoParamsPanels(): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>(DOUBAO_VIDEO_PARAMS_PANEL_SELECTOR)]
    .filter(panel => isPresentInLayout(panel));
}

// 面板认错了和面板真没这一项，报出来长得一样，所以把在场的每个面板的文字都列出来：
// 有一个面板写着「比例 时长」而另一个是空的 → 是挑错了节点；只有一个且没有时长 → 是模型没这项。
function describeDoubaoVideoParamsPanels(): string {
  const total = document.querySelectorAll(DOUBAO_VIDEO_PARAMS_PANEL_SELECTOR).length;
  const present = presentDoubaoVideoParamsPanels();
  const summaries = present
    .map((panel, index) => `#${index + 1}「${(panel.innerText ?? "").replace(/\s+/g, " ").trim() || "空"}」`)
    .join("，");
  return `面板节点 ${present.length}/${total} 个在场${summaries ? `：${summaries}` : ""}。`;
}

// 「比例 · 时长」面板：比例是一排 button，时长是一个 radix slider。
// 触发按钮上的文字就是当前生效值（例如 "16:9 · 4s"），拿它做回读断言。
async function applyDoubaoVideoParams(job: Job): Promise<void> {
  const ratio = readDoubaoVideoRatio(job.metadata);
  const seconds = readDoubaoVideoDurationSeconds(job.metadata);
  if (!ratio && seconds === undefined) return;

  const trigger = document.querySelector<HTMLElement>(DOUBAO_VIDEO_PARAMS_TRIGGER_SELECTOR);
  if (!trigger) throw new Error("豆包视频「比例 · 时长」按钮未找到，可能不在视频生成模式。");
  if (isDoubaoVideoParamsApplied(trigger.innerText ?? "", { ratio, seconds })) return;

  clickDoubaoControl(trigger);
  const panel = await waitUntilTruthy(() => findDoubaoVideoParamsPanel("div.grid button"), 5_000);
  if (!panel) throw new Error(`点击「比例 · 时长」后参数面板未出现。${describeDoubaoVideoParamsPanels()}`);

  try {
    if (ratio) await selectDoubaoVideoRatio(panel, ratio);
    if (seconds !== undefined) await setDoubaoVideoDuration(seconds);
  } catch (error) {
    closeDoubaoDropdown();
    throw error;
  }
  closeDoubaoDropdown();

  const applied = await waitUntilTruthy(() => {
    const current = document.querySelector<HTMLElement>(DOUBAO_VIDEO_PARAMS_TRIGGER_SELECTOR);
    return current && isDoubaoVideoParamsApplied(current.innerText ?? "", { ratio, seconds }) ? current : null;
  }, 5_000);
  if (!applied) {
    const current = document.querySelector<HTMLElement>(DOUBAO_VIDEO_PARAMS_TRIGGER_SELECTOR)?.innerText ?? "";
    const parsed = parseDoubaoVideoParamsTrigger(current);
    const wanted = [ratio ?? "（不改）", seconds === undefined ? "（不改）" : `${seconds}s`].join(" · ");
    const durationHint = seconds !== undefined && parsed && parsed.seconds !== seconds
      ? `当前模型实际接受 ${parsed.seconds}s。`
      : "";
    throw new Error(
      `豆包视频参数未设置成「${wanted}」，当前是「${parsed ? `${parsed.ratio} · ${parsed.seconds}s` : current.trim() || "未知"}」。${durationHint}`
    );
  }
}

async function selectDoubaoVideoRatio(panel: HTMLElement, ratio: string): Promise<void> {
  const buttons = [...panel.querySelectorAll<HTMLButtonElement>("div.grid button")]
    .filter(button => isPresentInLayout(button));
  const match = matchDoubaoVideoRatioOption(buttons.map(button => button.innerText ?? ""), ratio);
  if ("errorMessage" in match) throw new Error(match.errorMessage);
  buttons[match.index]!.click();
  await sleep(200);
}

// 时长 slider 用键盘驱动最稳：拖拽要算像素，而 ArrowLeft/ArrowRight 每次正好动 1 格。
// 起点固定 4s、每格 1s，但终点跟着模型变（2.0 家族 15s，Seedance 2.5 30s），
// 所以上限以滑块自己的 aria-valuemax 为准。切模型会重建整个面板，旧的 thumb 引用
// 一脱离文档按键就再也不生效（只会看到「卡在某个秒数」），因此每轮都重新取节点。
// 面板打开时 actionbar 会同步更新，但真正的提交结果仍由调用方回读触发按钮确认。
async function setDoubaoVideoDuration(seconds: number): Promise<void> {
  const wantedSliderValue = seconds - DOUBAO_VIDEO_MIN_DURATION_SECONDS;
  const readThumb = () => findDoubaoVideoParamsPanel(DOUBAO_VIDEO_SLIDER_THUMB_SELECTOR)
    ?.querySelector<HTMLElement>(DOUBAO_VIDEO_SLIDER_THUMB_SELECTOR) ?? null;

  // 面板的外壳先挂上、里面的 slider 晚一拍才渲染是常事（2026-09-01 一单就死在这儿：
  // 从面板出现到抛错不到 1s，第一发查不到就判了死）。所以这里等一等，并把面板里到底
  // 有什么写进错误信息 —— 好区分「渲染慢」和「这个模型压根没有时长这一项」。
  if (!(await waitUntilTruthy(readThumb, 3_000))) {
    throw new Error(`豆包视频时长滑块未找到。${describeDoubaoVideoParamsPanels()}`);
  }

  // 刚切完模型时滑块可能还挂着上一个模型的量程，所以给它一点时间涨上来。
  const sliderMax = await waitUntilTruthy(() => {
    const max = Number(readThumb()?.getAttribute("aria-valuemax"));
    return Number.isFinite(max) && max >= wantedSliderValue ? max : null;
  }, 2_000);
  if (sliderMax === null) {
    const max = Number(readThumb()?.getAttribute("aria-valuemax"));
    const maxSeconds = Number.isFinite(max) ? `${max + DOUBAO_VIDEO_MIN_DURATION_SECONDS}s` : "未知";
    throw new Error(`豆包视频时长调不到 ${seconds}s，当前模型最多 ${maxSeconds}，请换支持更长时长的模型。`);
  }

  const maxSteps = DOUBAO_VIDEO_MAX_DURATION_SECONDS - DOUBAO_VIDEO_MIN_DURATION_SECONDS + 1;
  for (let guard = 0; guard < maxSteps; guard += 1) {
    const thumb = readThumb();
    if (!thumb) throw new Error("豆包视频时长滑块在调节过程中消失了。");
    const current = Number(thumb.getAttribute("aria-valuenow"));
    if (!Number.isFinite(current)) throw new Error("豆包视频时长滑块没有 aria-valuenow。");
    if (current === wantedSliderValue) return;

    const key = current > wantedSliderValue ? "ArrowLeft" : "ArrowRight";
    thumb.focus();
    thumb.dispatchEvent(new KeyboardEvent("keydown", { key, code: key, bubbles: true, cancelable: true }));
    thumb.dispatchEvent(new KeyboardEvent("keyup", { key, code: key, bubbles: true, cancelable: true }));

    const moved = await waitUntilTruthy(() => {
      const next = Number(readThumb()?.getAttribute("aria-valuenow"));
      return Number.isFinite(next) && next !== current ? next : null;
    }, 600);
    if (moved === null) {
      const currentSeconds = current + DOUBAO_VIDEO_MIN_DURATION_SECONDS;
      throw new Error(`豆包视频时长卡在 ${currentSeconds}s，调不到 ${seconds}s。`);
    }
  }
  throw new Error(`豆包视频时长未能调到 ${seconds}s，仍是 ${readAppliedDoubaoVideoSeconds() ?? "未知"}s。`);
}

// 触发按钮上的「比例 · 时长」才是真正生效的参数，滑块只是面板里的临时状态。
function readAppliedDoubaoVideoSeconds(): number | undefined {
  const text = document.querySelector<HTMLElement>(DOUBAO_VIDEO_PARAMS_TRIGGER_SELECTOR)?.innerText ?? "";
  return parseDoubaoVideoParamsTrigger(text)?.seconds;
}

async function selectDoubaoModel(
  model: string,
  triggerSelector: string,
  jobId?: string,
  options: { force?: boolean } = {}
): Promise<void> {
  const trigger = document.querySelector<HTMLElement>(triggerSelector);
  if (!trigger) {
    const controls = describeDoubaoComposerControls();
    await probeDoubaoComposer("model_trigger_missing");
    throw new Error(`豆包「模型」按钮未找到，可能不在对应的生成模式。输入区控件：${controls.join(" | ")}`);
  }
  if (jobId) await traceJob(jobId, "doubao_model_trigger", { wanted: model, triggerText: trigger.innerText ?? "" });
  if (!options.force && isDoubaoModelSelected(trigger.innerText ?? "", model)) {
    if (jobId) await traceJob(jobId, "doubao_model_already_selected", { wanted: model });
    return;
  }

  clickDoubaoControl(trigger);
  const menu = await waitUntilTruthy(() => {
    const element = document.querySelector<HTMLElement>(DOUBAO_MENU_SELECTOR);
    return element && isPresentInLayout(element) ? element : null;
  }, 5_000);
  if (!menu) throw new Error("点击「模型」后下拉菜单未出现。");

  try {
    const options = [...menu.querySelectorAll<HTMLElement>(DOUBAO_MENU_ITEM_SELECTOR)];
    if (jobId) {
      await traceJob(jobId, "doubao_model_menu", {
        options: options.map(option => doubaoModelOptionName(option.innerText ?? ""))
      });
    }
    const match = matchDoubaoModelOption(options.map(option => option.innerText ?? ""), model);
    if ("errorMessage" in match) throw new Error(match.errorMessage);
    clickDoubaoControl(options[match.index]);
  } catch (error) {
    closeDoubaoDropdown();
    throw error;
  }

  // 收费模型（例如带「升级」角标的 5.0 Pro）点了也可能选不上，
  // 所以必须以触发按钮的回显为准，而不是以点击成功为准。
  const applied = await waitUntilTruthy(() => {
    const current = document.querySelector<HTMLElement>(triggerSelector);
    return current && isDoubaoModelSelected(current.innerText ?? "", model) ? current : null;
  }, 5_000);
  if (!applied) {
    closeDoubaoDropdown();
    const current = doubaoModelTriggerName(
      document.querySelector<HTMLElement>(triggerSelector)?.innerText ?? ""
    );
    throw new Error(`豆包模型未切换到「${model}」，当前仍是「${current || "未知"}」，可能需要更高权益。`);
  }
  if (jobId) {
    await traceJob(jobId, "doubao_model_applied", {
      wanted: model,
      triggerText: document.querySelector<HTMLElement>(triggerSelector)?.innerText ?? ""
    });
  }
}

// radix 的 trigger/menuitem 只监听 pointerdown/mouseup，单纯 .click() 不会展开。
function clickDoubaoControl(element: HTMLElement): void {
  element.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true }));
  element.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
  element.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true }));
  element.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true }));
  element.click();
}

function closeDoubaoDropdown(): void {
  if (!document.querySelector(`${DOUBAO_MENU_SELECTOR},${DOUBAO_VIDEO_PARAMS_PANEL_SELECTOR}`)) return;
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true }));
}

// 2026-12 豆包改版：模式入口是输入框下方那排 chip（对话 › / 项目 › / 图片生成 / 视频生成 …），
// 纯文本 div，没有 button/role/testid。所以按「文案完全一致的最内层节点」认，
// 再往上找真正可点击的容器去点 —— 点叶子的文字节点不会触发 React 的切换。
function doubaoModeChipLeaves(labels: readonly string[]): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>("*")].filter(element => {
    if (element.childElementCount > 3 || !isPresentInLayout(element)) return false;
    if (!doubaoElementMatchesMode([element.textContent], labels)) return false;
    // 只认最内层：容器会带着同样的文本
    return ![...element.querySelectorAll<HTMLElement>("*")]
      .some(child => doubaoElementMatchesMode([child.textContent], labels));
  });
}

function doubaoClickableAncestor(leaf: HTMLElement): HTMLElement | null {
  let node: HTMLElement | null = leaf;
  for (let depth = 0; node && depth < 6; depth += 1) {
    const role = node.getAttribute("role");
    if (node.tagName === "BUTTON" || node.tagName === "A" || role === "button" || role === "tab") return node;
    if (getComputedStyle(node).cursor === "pointer") return node;
    node = node.parentElement;
  }
  return null;
}

function findDoubaoToolbarButton(labels: readonly string[]): HTMLElement | null {
  const leaves = doubaoModeChipLeaves(labels);
  if (leaves.length > 0) {
    // 页面别处也可能有同名文本（会话标题之类），取离输入框最近的那一排。
    const anchor = [...document.querySelectorAll<HTMLElement>("[data-placeholder]")].find(isPresentInLayout);
    const anchorTop = anchor?.getBoundingClientRect().top ?? 0;
    const near = leaves
      .filter(leaf => leaf.getBoundingClientRect().top >= anchorTop - 40)
      .sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top);
    const target = near[0] ?? leaves[leaves.length - 1];
    return doubaoClickableAncestor(target) ?? target;
  }

  return [...document.querySelectorAll<HTMLElement>("button,[role='button'],[role='tab']")]
    .find(element => isPresentInLayout(element) && doubaoElementMatchesMode([
      element.innerText,
      element.getAttribute("aria-label"),
      element.getAttribute("title")
    ], labels)) ?? null;
}

// 诊断用：把模式 chip 的选中态、可点击容器、cursor 一并记进 trace。
function describeDoubaoModeChips(): string[] {
  const labels = ["对话", "项目", ...DOUBAO_IMAGE_MODE_LABELS, ...DOUBAO_VIDEO_MODE_LABELS, "帮我写作", "音乐生成", "录音转写"];
  return doubaoModeChipLeaves(labels).slice(0, 12).map(leaf => {
    const host = doubaoClickableAncestor(leaf) ?? leaf;
    return `${(leaf.textContent ?? "").trim().slice(0, 8)}|leaf=${leaf.tagName.toLowerCase()}`
      + `|host=${host.tagName.toLowerCase()}${host.getAttribute("role") ? `[${host.getAttribute("role")}]` : ""}`
      + `|sel=${host.getAttribute("aria-selected") ?? host.getAttribute("data-state") ?? "-"}`
      + `|cursor=${getComputedStyle(host).cursor}`
      + `|cls=${(host.className || "").toString().slice(0, 60)}`;
  });
}

// 打开标签页后 actionbar 是异步渲染的，按钮晚到几秒很常见，先等再报错。
async function waitForDoubaoToolbarButton(
  labels: readonly string[],
  timeoutMs = 5_000
): Promise<HTMLElement | null> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const button = findDoubaoToolbarButton(labels);
    if (button || Date.now() >= deadline) return button;
    await sleep(300);
  }
}

function findDoubaoSendButton(): HTMLButtonElement | null {
  return [...document.querySelectorAll<HTMLButtonElement>("button")]
    .find(button => isVisible(button) && getComputedStyle(button).backgroundColor === DOUBAO_BRAND_BLUE) ?? null;
}

const DOUBAO_ACTIONBAR_KEY_ATTRS = [
  "data-input-engine-actionbar-control-key",
  "data-input-engine-actionbar-render-entry-key"
] as const;

const DOUBAO_ACTIONBAR_SELECTOR = DOUBAO_ACTIONBAR_KEY_ATTRS.map(attr => `[${attr}]`).join(",");

function doubaoActionbarControls(): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>(DOUBAO_ACTIONBAR_SELECTOR)]
    .filter(element => isPresentInLayout(element));
}

// 输入框那一行的容器：从第一个已知控件往上走，直到这个祖先把所有控件都包住。
// 「+」自己不一定带 data-key，只能靠这个范围把它和侧栏的「+」区分开。
function findDoubaoActionbarRoot(): HTMLElement | null {
  const controls = doubaoActionbarControls();
  let root = controls[0]?.parentElement ?? null;
  while (root && !controls.every(control => root!.contains(control))) root = root.parentElement;
  return root;
}

// 附件入口先按 actionbar 的 data-key 认（upload/attach/file），
// 再在同一行里按文案退一步找，绝不扫全页面——侧栏的「新建对话 +」长得一样。
function findDoubaoAttachButton(): HTMLElement | null {
  const byKey = doubaoActionbarControls().find(element =>
    DOUBAO_ACTIONBAR_KEY_ATTRS.some(attr => isDoubaoAttachControlKey(element.getAttribute(attr) ?? "")));
  if (byKey) return byKey;

  const root = findDoubaoActionbarRoot();
  if (!root) return null;
  return [...root.querySelectorAll<HTMLElement>("button,[role='button']")]
    .find(element => isPresentInLayout(element) && isDoubaoAttachButtonLabel(elementLabel(element))) ?? null;
}

// 选择器全落空时把真实 DOM 结构发到 /debug-log：输入框、actionbar 的 data-* 全在 server.log 里，
// 不用开浏览器也能照着改选择器。
async function buildDoubaoComposerSnapshot(reason: string): Promise<Record<string, unknown>> {
  const editables = [...document.querySelectorAll<HTMLElement>("[contenteditable='true'],textarea")]
    .filter(isVisible)
    .map(element => element.outerHTML.slice(0, 400));
  const placeholderAttrs = [...document.querySelectorAll<HTMLElement>("[data-placeholder]")]
    .map(element => `${element.getAttribute("data-placeholder") ?? ""}${isPresentInLayout(element) ? "（可见）" : "（隐藏）"}`);
  const testids = [...new Set([...document.querySelectorAll<HTMLElement>("[data-testid]")]
    .map(element => element.getAttribute("data-testid") ?? ""))].filter(Boolean);
  const actionbarKeys = [...new Set([...document.querySelectorAll<HTMLElement>(
    "[data-input-engine-actionbar-control-key],[data-input-engine-actionbar-render-entry-key]"
  )].map(element =>
    `${element.getAttribute("data-input-engine-actionbar-control-key") ??
      element.getAttribute("data-input-engine-actionbar-render-entry-key")}=${elementLabel(element).slice(0, 16)}`
  ))];
  const buttons = [...document.querySelectorAll<HTMLElement>("button,[role='button']")]
    .filter(isVisible)
    .map(element => elementLabel(element).slice(0, 20))
    .slice(0, 40);
  // 2026-12 豆包改版后输入区不再有「图片生成」按钮，data-input-engine-* 全线消失，
  // 入口变成 data-testid（chat_input_* / skill_bar_*）。这里把输入区整段结构和这些节点的
  // outerHTML 都带出来，才够照着改选择器。
  const composerRoot = document.querySelector<HTMLElement>(
    "[data-testid='chat_input'],#input-engine-container"
  ) ?? doubaoComposerRoot();
  const composerTestidNodes = [...document.querySelectorAll<HTMLElement>(
    "[data-testid^='chat_input'],[data-testid^='skill_bar'],[data-testid*='mode'],[data-testid*='conversation-mode']"
  )]
    .filter(isPresentInLayout)
    .map(element => `${element.getAttribute("data-testid")} :: ${element.outerHTML.slice(0, 260)}`)
    .slice(0, 24);
  // 新版模式入口（对话 / 项目 / 图片生成 / 视频生成 …）是一排 chip，未必是 button，
  // 也未必带 data-testid。按「文本完全一致的最内层节点」扫一遍，把 tag/role/class 记下来。
  const modeEntryLabels = new Set(["对话", "项目", "图片生成", "图像生成", "视频生成", "更多技能"]);
  const modeEntryCandidates = [...document.querySelectorAll<HTMLElement>("*")]
    .filter(element => {
      if (element.childElementCount > 4 || !isPresentInLayout(element)) return false;
      const text = (element.textContent ?? "").replace(/\s+/g, "").trim();
      if (!modeEntryLabels.has(text)) return false;
      return ![...element.querySelectorAll<HTMLElement>("*")].some(child =>
        modeEntryLabels.has((child.textContent ?? "").replace(/\s+/g, "").trim()));
    })
    .map(element => `${element.tagName.toLowerCase()}`
      + `${element.getAttribute("role") ? `[role=${element.getAttribute("role")}]` : ""}`
      + `${element.getAttribute("data-testid") ? `[${element.getAttribute("data-testid")}]` : ""}`
      + ` cls=${(element.className || "").toString().slice(0, 80)}`
      + ` html=${element.outerHTML.slice(0, 160)}`)
    .slice(0, 20);
  return {
    reason,
    href: location.href,
    title: document.title,
    imageModeActive: isDoubaoImageModeActive(),
    placeholderAttrs,
    editables,
    testids: testids.slice(0, 60),
    actionbarKeys,
    actionbarControls: describeDoubaoActionbarControls(),
    composerControls: describeDoubaoComposerControls(),
    composerTestidNodes,
    modeEntryCandidates,
    composerOuterHtml: (composerRoot?.outerHTML ?? "").slice(0, 14000),
    buttons,
    bodyText: (document.body?.innerText ?? "").slice(0, 300)
  };
}

async function probeDoubaoComposer(reason: string): Promise<void> {
  try {
    await debugLog("doubao_composer_probe", await buildDoubaoComposerSnapshot(reason));
  } catch {
    // 诊断失败不影响主流程报错
  }
}

// 模型、比例这些控件改过 data-* 命名，找不到时把输入区那一圈的按钮连同 dataset 一起写进报错，
// 只看事件日志就能补选择器，不用人工翻 DOM。
function doubaoComposerRoot(): HTMLElement | null {
  let node = document.querySelector<HTMLElement>("[data-placeholder]")?.parentElement ?? null;
  for (let depth = 0; node && depth < 8; depth += 1) {
    if (node.querySelector("button,[role='button']")) return node;
    node = node.parentElement;
  }
  return null;
}

function describeDoubaoComposerControls(): string[] {
  const root = doubaoComposerRoot();
  if (!root) return ["（未找到输入区容器）"];
  return [...root.querySelectorAll<HTMLElement>("button,[role='button']")]
    .filter(isVisible)
    .map(element => {
      const data = Object.entries(element.dataset).map(([key, value]) => `${key}=${value}`).join(",");
      return `${elementLabel(element).slice(0, 24)}${data ? `[${data}]` : ""}`;
    })
    .slice(0, 20);
}

// 认不出附件入口时把整行控件记进 trace，下次直接照着 key/文案补匹配规则。
function describeDoubaoActionbarControls(): string[] {  const keyed = doubaoActionbarControls().map(element => {
    const key = DOUBAO_ACTIONBAR_KEY_ATTRS.map(attr => element.getAttribute(attr)).find(Boolean) ?? "";
    return `key=${key}:${elementLabel(element).slice(0, 24)}`;
  });
  const root = findDoubaoActionbarRoot();
  const plain = root
    ? [...root.querySelectorAll<HTMLElement>("button,[role='button']")]
      .filter(element => isPresentInLayout(element))
      .map(element => `btn:${elementLabel(element).slice(0, 24)}`)
    : [];
  return [...keyed, ...plain].slice(0, 32);
}

async function waitForDoubaoUploadReady(jobId: string): Promise<void> {
  await report(jobId, "waiting_upload_ready");
  for (let attempt = 0; attempt < 120; attempt += 1) {
    if (findDoubaoSendButton()) return;
    await sleep(500);
  }
  throw new Error("豆包图片上传未在超时前完成。");
}

// 视频模式的参考图：和图片模式共用 file input，但就绪信号只有「发送按钮变蓝」这一个，
// 而视频模式此时输入框还是空的，蓝按钮不一定会亮。超时就把 actionbar 记进 trace 再报错，
// 不吞掉——否则会发出一条没带参考图的提示词，看起来还像成功了。
async function uploadDoubaoVideoReferences(job: Job): Promise<void> {
  await report(job.id, "uploading");
  await uploadSources(job);
  try {
    await waitForDoubaoUploadReady(job.id);
  } catch {
    await traceJob(job.id, "doubao_video_reference_upload_timeout", {
      sourceImageCount: job.sourceImages.length,
      actionbarControls: describeDoubaoActionbarControls()
    });
    throw new Error(
      `豆包视频参考图（${job.sourceImages.length} 张）上传后未等到可发送状态，已中止，避免发出不带参考图的提示词。`
    );
  }
  await traceJob(job.id, "doubao_video_reference_uploaded", { sourceImageCount: job.sourceImages.length });
}

async function fillPromptAndSendOriginal(prompt: string): Promise<void> {
  const composer = fillPrompt(prompt);
  await sleep(300);
  const sendButton = findSendButton();
  if (sendButton) {
    sendButton.click();
  } else {
    composer.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true }));
  }
  await waitForPromptSubmitted(prompt);
}

async function fillPromptPasteSourcesAndSendGemini(job: Job, prompt: string): Promise<void> {
  // 顺序有讲究：先切到视频模式（输入框会重排、模型和尺寸下拉才挂上去），
  // 再选模型（聊天模式也有这个下拉，所以放在 if 外面），最后设尺寸。
  if (job.mode === "video") await enterGeminiVideoMode(job);
  await applyGeminiModel(job);
  await applyGeminiThinking(job);
  if (job.mode === "video") await applyGeminiVideoRatio(job);

  await report(job.id, "sending_prompt");
  const composer = fillPrompt(prompt);
  if (job.sourceImages.length > 0) {
    await report(job.id, "uploading");
    // 视频模式的参考图有独立入口，往输入框贴图不一定被当成参考图。
    if (job.mode === "video") await uploadGeminiVideoReferences(job, composer);
    else await pasteGeminiSources(job, composer);
    await waitForGeminiUploadReady(job.id);
  }

  if (await submitGeminiPromptWithFallback(job, composer, prompt)) return;
  await traceJob(job.id, "gemini_submit_failed_diagnostics", describeGeminiSubmitState(job.id));
  if (job.sourceImages.length > 0) {
    throw new RetryableJobError("Gemini send control was not ready after image upload.");
  }

  throw new RetryableJobError(`Prompt was filled but no submitted Gemini user turn appeared.`);
}

function describeGeminiSubmitState(jobId: string): Record<string, unknown> {
  const jobIdEl = [...document.querySelectorAll<HTMLElement>("*")]
    .find(el => {
      const txt = el.textContent || "";
      return txt.includes(jobId) && ![...el.children].some(child => (child.textContent || "").includes(jobId));
    }) ?? null;
  const ancestry: Array<Record<string, unknown>> = [];
  let cur: HTMLElement | null = jobIdEl;
  for (let i = 0; cur && i < 10; i += 1) {
    const attrs: Record<string, string> = {};
    for (const attr of [...cur.attributes]) {
      if (attr.name !== "class" && attr.name !== "style") {
        attrs[attr.name] = attr.value.slice(0, 60);
      }
    }
    ancestry.push({
      depth: i,
      tag: cur.tagName.toLowerCase(),
      attrs,
      childCount: cur.children.length,
      siblingCount: cur.parentElement?.children.length ?? 0,
      textLen: (cur.innerText || "").length
    });
    cur = cur.parentElement;
  }
  const imgs = [...document.querySelectorAll<HTMLImageElement>("img")]
    .filter(img => img.naturalWidth >= 200 || img.width >= 200)
    .slice(0, 5)
    .map(img => {
      const pAttrs: Array<Record<string, unknown>> = [];
      let p: HTMLElement | null = img.parentElement;
      for (let i = 0; p && i < 6; i += 1) {
        const attrs: Record<string, string> = {};
        for (const attr of [...p.attributes]) {
          if (attr.name !== "class" && attr.name !== "style") attrs[attr.name] = attr.value.slice(0, 50);
        }
        pAttrs.push({ tag: p.tagName.toLowerCase(), attrs, childCount: p.children.length });
        p = p.parentElement;
      }
      return {
        src: (img.currentSrc || img.src || "").slice(0, 100),
        w: img.naturalWidth || img.width,
        h: img.naturalHeight || img.height,
        alt: (img.alt || "").slice(0, 60),
        parents: pAttrs
      };
    });
  const conversationSections = [...document.querySelectorAll<HTMLElement>('article[aria-label="Conversation"] section, [data-testid="latest-turn-exchange"] section, section[data-test-id]')]
    .slice(0, 10)
    .map(sec => {
      const attrs: Record<string, string> = {};
      for (const attr of [...sec.attributes]) {
        if (attr.name !== "class" && attr.name !== "style") attrs[attr.name] = attr.value.slice(0, 60);
      }
      return { attrs, text: (sec.innerText || "").slice(0, 80) };
    });
  const imageContainerButtons = [...document.querySelectorAll<HTMLElement>('[data-testid="image-media-container"] button, [data-testid="image-media-container"] [role="button"], [data-testid="image-media-container"] a')]
    .map(b => ({
      tag: b.tagName.toLowerCase(),
      text: (b.innerText || "").trim().slice(0, 40),
      aria: (b.getAttribute("aria-label") || "").slice(0, 60),
      title: (b.getAttribute("title") || "").slice(0, 40),
      testId: b.getAttribute("data-testid") || b.getAttribute("data-test-id") || null,
      present: isPresentInLayout(b)
    }));
  const composerButtons = geminiScopeButtons(geminiComposerScope()).map(b => ({
    tag: b.tagName.toLowerCase(),
    text: (b.innerText || "").trim().slice(0, 40),
    aria: (b.getAttribute("aria-label") || "").slice(0, 60),
    testId: b.getAttribute("data-testid") || b.getAttribute("data-test-id") || null,
    disabled: b.hasAttribute("disabled") || b.getAttribute("aria-disabled") === "true"
  }));
  return {
    href: location.href,
    conversationSections,
    imageContainerButtons,
    composerButtons
  };
}

// Gemini 的视频生成入口在输入框的「+」菜单里（Create video），点完输入框上会多出
// 一个「Videos」chip 和一个尺寸下拉。这些控件都没有稳定的 class/data-*，
// 所以统一按「输入框附近的可见按钮 + 文案」找，找不到时把实际读到的文案写进 trace，
// 下次改选择器不用再靠猜。
function geminiComposerScope(): ParentNode {
  const composer = findComposer();
  if (!(composer instanceof HTMLElement)) return document;
  let scope: HTMLElement = composer;
  for (let depth = 0; depth < 6; depth += 1) {
    const parent = scope.parentElement;
    if (!parent || parent === document.body) break;
    scope = parent;
  }
  return scope;
}

function geminiScopeButtons(scope: ParentNode): HTMLElement[] {
  return [...scope.querySelectorAll<HTMLElement>("button,[role='button'],[role='combobox']")]
    .filter(isPresentInLayout);
}

function isGeminiVideoModeActive(): boolean {
  const placeholder = [...document.querySelectorAll<HTMLElement>("[data-placeholder],[aria-label],[placeholder]")]
    .filter(isPresentInLayout)
    .some(element => isGeminiVideoPlaceholder(
      `${element.getAttribute("data-placeholder") ?? ""} ${element.getAttribute("placeholder") ?? ""} ${element.getAttribute("aria-label") ?? ""}`
    ));
  if (placeholder) return true;
  return geminiScopeButtons(geminiComposerScope()).some(button => isGeminiVideoModeChipLabel(elementLabel(button)));
}

function findGeminiToolsMenuButton(): HTMLElement | null {
  const buttons = geminiScopeButtons(geminiComposerScope());
  const labelled = buttons.find(button =>
    /upload and tools|upload files|add files|tools|上传|工具|添加/i.test(elementAccessibleLabel(button)));
  if (labelled) return labelled;
  // 「+」按钮有时只有图标没有任何文案，退一步认输入框旁边那个开菜单的无文案按钮。
  const iconOnly = buttons.find(button => button.getAttribute("aria-haspopup") === "menu" && !elementLabel(button));
  return iconOnly ?? findUploadMenuButton();
}

function findGeminiOverlayItems(): HTMLElement[] {
  const selector = [
    "[role='menu'] [role='menuitem']",
    "[role='menu'] [role='menuitemradio']",
    "[role='menu'] button",
    "[role='listbox'] [role='option']",
    ".mat-mdc-menu-panel button",
    ".cdk-overlay-pane [role='menuitem']"
  ].join(",");
  const items = [...document.querySelectorAll<HTMLElement>(selector)].filter(isPresentInLayout);
  // 取最内层命中，避免同一项既匹配 [role=menuitem] 又匹配里面的 button 时重复。
  return items.filter(item => !items.some(other => other !== item && item.contains(other)));
}

function closeGeminiOverlay(): void {
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true }));
}

async function enterGeminiVideoMode(job: Job): Promise<void> {
  if (isGeminiVideoModeActive()) {
    await traceJob(job.id, "gemini_video_mode_already_active", {});
    return;
  }

  const menuButton = findGeminiToolsMenuButton();
  if (!menuButton) {
    await traceJob(job.id, "gemini_video_tools_button_missing", {
      buttons: geminiScopeButtons(geminiComposerScope()).slice(0, 24).map(button => elementAccessibleLabel(button).slice(0, 40))
    });
    throw new Error("Gemini 输入框上的「+」工具菜单按钮未找到。");
  }
  menuButton.click();

  const entry = await waitUntilTruthy(() => {
    const items = findGeminiOverlayItems();
    return items.find(item => isGeminiVideoToolLabel(elementLabel(item))) ?? null;
  }, 5_000);
  if (!entry) {
    const labels = findGeminiOverlayItems().map(item => elementLabel(item).slice(0, 40));
    await traceJob(job.id, "gemini_video_menu_probe", { items: labels.slice(0, 24) });
    closeGeminiOverlay();
    throw new Error(`Gemini「+」菜单里没找到「Create video」。读到的菜单项：${labels.filter(Boolean).join("、") || "（未读到）"}`);
  }
  // 切模式可能带一次 SPA 跳转，先告诉 background 这次 reload 是预期的，
  // 否则它的「意外刷新」恢复逻辑会把任务判失败（和 startGeminiNewChat 一致）。
  await setExpectingNavigation(true);
  try {
    entry.click();
    const active = await waitUntilTruthy(() => (isGeminiVideoModeActive() ? true : null), 15_000);
    if (!active) throw new Error("点击「Create video」后未能进入 Gemini 视频生成模式。");
  } finally {
    await setExpectingNavigation(false);
  }
  await traceJob(job.id, "gemini_video_mode_entered", {});
}

// 尺寸下拉的触发按钮上写着当前生效值（例如 "Landscape (16:9)"），拿它做回读断言。
function findGeminiVideoRatioTrigger(): HTMLElement | null {
  const buttons = geminiScopeButtons(geminiComposerScope())
    .filter(button => !isGeminiVideoModeChipLabel(elementLabel(button)));
  return buttons.find(button => {
    const label = elementLabel(button);
    return /\d+\s*[:：]\s*\d+/.test(label) || /landscape|portrait|横屏|竖屏/i.test(label);
  }) ?? null;
}

async function applyGeminiVideoRatio(job: Job): Promise<void> {
  const ratio = readGeminiVideoRatio(job.metadata);
  if (!ratio) return;

  const trigger = await waitUntilTruthy(findGeminiVideoRatioTrigger, 8_000);
  if (!trigger) {
    await traceJob(job.id, "gemini_video_ratio_trigger_missing", {
      buttons: geminiScopeButtons(geminiComposerScope()).slice(0, 24).map(button => elementLabel(button).slice(0, 40))
    });
    throw new Error("Gemini 视频尺寸下拉未找到，可能没进入视频生成模式。");
  }
  if (isGeminiVideoRatioApplied(elementLabel(trigger), ratio)) {
    await traceJob(job.id, "gemini_video_ratio_already_applied", { ratio });
    return;
  }

  trigger.click();
  const options = await waitUntilTruthy(() => {
    const items = findGeminiOverlayItems();
    return items.length > 0 ? items : null;
  }, 5_000);
  if (!options) throw new Error("点击 Gemini 视频尺寸后下拉没有出现。");

  const match = matchGeminiVideoRatioOption(options.map(elementLabel), ratio);
  if ("errorMessage" in match) {
    await traceJob(job.id, "gemini_video_ratio_probe", { wanted: ratio, options: options.map(item => elementLabel(item).slice(0, 40)) });
    closeGeminiOverlay();
    throw new Error(match.errorMessage);
  }
  options[match.index]!.click();

  const applied = await waitUntilTruthy(() => {
    const current = findGeminiVideoRatioTrigger();
    return current && isGeminiVideoRatioApplied(elementLabel(current), ratio) ? current : null;
  }, 5_000);
  if (!applied) {
    closeGeminiOverlay();
    const current = findGeminiVideoRatioTrigger();
    throw new Error(`Gemini 视频尺寸未设置成「${ratio}」，当前是「${current ? elementLabel(current) : "未知"}」。`);
  }
  await traceJob(job.id, "gemini_video_ratio_applied", { ratio, trigger: elementLabel(applied) });
}

// 模型下拉在输入框右下角，按钮上写着当前模型的短名（"Flash" / "Pro"），
// 下拉项则是「3.7 Flash + 一句说明」，所以匹配走 geminiModel.ts 的系列 + 版本逻辑。
function findGeminiModelTrigger(): HTMLElement | null {
  return geminiScopeButtons(geminiComposerScope())
    .find(button => isGeminiModelTriggerLabel(elementLabel(button))) ?? null;
}

async function applyGeminiModel(job: Job): Promise<void> {
  const model = readGeminiModel(job.metadata);
  if (!model) return;

  const trigger = await waitUntilTruthy(findGeminiModelTrigger, 8_000);
  if (!trigger) {
    await traceJob(job.id, "gemini_model_trigger_missing", {
      buttons: geminiScopeButtons(geminiComposerScope()).slice(0, 24).map(button => elementLabel(button).slice(0, 40))
    });
    throw new Error("Gemini 模型下拉未找到。");
  }
  if (isGeminiModelApplied(elementLabel(trigger), model)) {
    await traceJob(job.id, "gemini_model_already_applied", { model, trigger: elementLabel(trigger) });
    return;
  }

  trigger.click();
  const options = await waitUntilTruthy(() => {
    const items = findGeminiOverlayItems();
    return items.length > 0 ? items : null;
  }, 5_000);
  if (!options) throw new Error("点击 Gemini 模型下拉后没有出现选项。");

  const match = matchGeminiModelOption(options.map(elementLabel), model);
  if ("errorMessage" in match) {
    await traceJob(job.id, "gemini_model_probe", { wanted: model, options: options.map(item => elementLabel(item).slice(0, 60)) });
    closeGeminiOverlay();
    throw new Error(match.errorMessage);
  }
  // 新版菜单项是 Angular 自定义元素，单纯 .click() 不会触发选择，需要完整的指针事件序列。
  fireGeminiPointerClick(options[match.index]!);

  const applied = await waitUntilTruthy(() => {
    const current = findGeminiModelTrigger();
    return current && isGeminiModelApplied(elementLabel(current), model) ? current : null;
  }, 5_000);
  if (!applied) {
    closeGeminiOverlay();
    const current = findGeminiModelTrigger();
    throw new Error(`Gemini 模型未切到「${model}」，当前是「${current ? elementLabel(current) : "未知"}」。`);
  }
  await traceJob(job.id, "gemini_model_applied", { model, trigger: elementLabel(applied) });
}

function fireGeminiPointerClick(element: HTMLElement): void {
  for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) {
    const Ctor = type.startsWith("pointer") ? PointerEvent : MouseEvent;
    element.dispatchEvent(new Ctor(type, { bubbles: true, cancelable: true, composed: true, view: window, button: 0 }));
  }
}

// 思考等级：模式选择器里的二级菜单。先打开选择器，点「思考等级」，再在子菜单里选。
async function applyGeminiThinking(job: Job): Promise<void> {
  const wanted = readGeminiThinking(job.metadata);
  if (!wanted) return;

  const trigger = await waitUntilTruthy(findGeminiModelTrigger, 8_000);
  if (!trigger) throw new Error("Gemini 模式选择器未找到，无法设置思考等级。");

  fireGeminiPointerClick(trigger);
  const first = await waitUntilTruthy(() => {
    const items = findGeminiOverlayItems();
    return items.length > 0 ? items : null;
  }, 5_000);
  if (!first) throw new Error("Gemini 模式选择器打开后没有选项。");

  const level = first.find(item => isGeminiThinkingMenuItemLabel(elementLabel(item)));
  if (!level) {
    await traceJob(job.id, "gemini_thinking_probe", { stage: "menu", options: first.map(item => elementLabel(item).slice(0, 60)) });
    closeGeminiOverlay();
    throw new Error("Gemini 下拉里没有「思考等级」。");
  }

  const firstLabels = new Set(first.map(elementLabel));
  fireGeminiPointerClick(level);
  await new Promise(resolve => setTimeout(resolve, 800));
  const submenu = findGeminiOverlayItems();
  const fresh = submenu.filter(item => !firstLabels.has(elementLabel(item)));
  const pool = fresh.length > 0 ? fresh : submenu;

  const match = matchGeminiThinkingOption(pool.map(elementLabel), wanted);
  if ("errorMessage" in match) {
    await traceJob(job.id, "gemini_thinking_probe", { stage: "submenu", wanted, options: pool.map(item => elementLabel(item).slice(0, 60)) });
    closeGeminiOverlay();
    throw new Error(match.errorMessage);
  }
  const hit = pool[match.index]!;
  fireGeminiPointerClick(hit);
  await new Promise(resolve => setTimeout(resolve, 800));
  closeGeminiOverlay();
  await traceJob(job.id, "gemini_thinking_applied", { wanted, option: elementLabel(hit).slice(0, 60) });
}

// 视频模式的参考图：尺寸下拉左边有个「图片+」图标按钮。
// 不去点那个按钮本身（可能直接唤起系统文件对话框，那会把浏览器卡住），
// 只借它/「+」菜单把 Angular 里那个隐藏 input[type=file] 渲染出来，再往里塞文件。
function findGeminiVideoReferenceButton(): HTMLElement | null {
  return geminiScopeButtons(geminiComposerScope())
    .find(button => isGeminiVideoReferenceButtonLabel(elementAccessibleLabel(button))) ?? null;
}

function findGeminiImageFileInput(): HTMLInputElement | null {
  const inputs = [...document.querySelectorAll<HTMLInputElement>('input[type="file"]')];
  return inputs.find(input => /image|\.png|\.jpe?g|\.webp/i.test(input.accept)) ?? inputs.at(-1) ?? null;
}

// 附件数量：传上去的参考图会在输入框里变成缩略图卡片，卡片上带一个删除按钮。
// 两种数法取大的那个，缩略图还在转圈时至少删除按钮已经在了。
function countGeminiComposerAttachments(): number {
  const scope = geminiComposerScope();
  const thumbnails = [...scope.querySelectorAll<HTMLImageElement>("img")]
    .filter(image => isPresentInLayout(image) && /^(blob:|data:)/.test(image.getAttribute("src") ?? "")).length;
  const removals = geminiScopeButtons(scope)
    .filter(button => /remove|delete|移除|删除/i.test(elementAccessibleLabel(button))).length;
  return Math.max(thumbnails, removals);
}

async function waitForGeminiAttachmentCount(target: number, timeoutMs: number): Promise<number | null> {
  return waitUntilTruthy(() => {
    const count = countGeminiComposerAttachments();
    return count >= target ? count : null;
  }, timeoutMs);
}

function assignFilesToInput(input: HTMLInputElement, files: File[]): void {
  const transfer = new DataTransfer();
  for (const file of files) transfer.items.add(file);
  input.files = transfer.files;
  input.dispatchEvent(new Event("change", { bubbles: true }));
}

async function materializeGeminiFileInput(job: Job): Promise<{ input: HTMLInputElement; via: string } | null> {
  const existing = findGeminiImageFileInput();
  if (existing) return { input: existing, via: "existing" };

  // 「+」工具菜单一展开，隐藏的 file input 就跟着渲染出来了（和聊天模式上传同一条路）。
  for (const [via, button] of [["tools_menu", findGeminiToolsMenuButton()], ["reference_button", findGeminiVideoReferenceButton()]] as const) {
    if (!button) continue;
    button.click();
    const input = await waitUntilTruthy(findGeminiImageFileInput, 2_000);
    closeGeminiOverlay();
    if (input) return { input, via };
    await traceJob(job.id, "gemini_video_reference_input_missing", { via });
  }
  return null;
}

async function uploadGeminiVideoReferences(
  job: Job,
  composer: HTMLElement | HTMLTextAreaElement
): Promise<void> {
  const files = await Promise.all(job.sourceImages.map((source, index) => sourceToFile(source, index)));
  const before = countGeminiComposerAttachments();
  const target = await materializeGeminiFileInput(job);
  if (!target) {
    // 实在找不到 file input 就退回聊天模式那条「往输入框贴图」的老路，
    // 别让任务直接死掉；到底认不认参考图，看后面的 accepted 数。
    await traceJob(job.id, "gemini_video_reference_fallback_paste", {
      buttons: geminiScopeButtons(geminiComposerScope()).slice(0, 24)
        .map(button => elementAccessibleLabel(button).slice(0, 40))
    });
    await pasteGeminiSources(job, composer);
  } else if (target.input.multiple || files.length === 1) {
    assignFilesToInput(target.input, files);
  } else {
    // 单选 input 只能一张一张来，每张都等缩略图出现再传下一张。
    for (const [index, file] of files.entries()) {
      const input = index === 0 ? target.input : (await materializeGeminiFileInput(job))?.input;
      if (!input) throw new Error(`Gemini 参考图第 ${index + 1} 张没找到可用的文件输入框。`);
      assignFilesToInput(input, [file]);
      await waitForGeminiAttachmentCount(before + index + 1, 30_000);
    }
  }

  const accepted = (await waitForGeminiAttachmentCount(before + files.length, 30_000))
    ?? countGeminiComposerAttachments();
  await traceJob(job.id, "gemini_video_reference_uploaded", {
    requested: files.length,
    accepted: accepted - before,
    multiple: target?.input.multiple ?? null,
    via: target?.via ?? "paste"
  });
  if (accepted <= before) {
    throw new Error(`Gemini 视频参考图没传上去（输入框里没出现缩略图，请求 ${files.length} 张）。`);
  }
}

async function submitGeminiPromptWithFallback(
  job: Job,
  composer: HTMLElement | HTMLTextAreaElement,
  prompt: string
): Promise<boolean> {
  let reportedWaiting = false;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const sendControl = findGeminiSendControl();
    if (sendControl && !isGeminiSendDisabled(sendControl)) {
      clickGeminiSendControl(sendControl);
      if (await waitForSubmittedPrompt(prompt, 4, 250)) return true;
    } else if (!reportedWaiting) {
      reportedWaiting = true;
      await report(job.id, "waiting_upload_ready");
    }

    dispatchGeminiEnter(composer);
    if (await waitForSubmittedPrompt(prompt, 2, 250)) return true;
    await sleep(250);
  }

  return false;
}

function clickGeminiSendControl(control: HTMLElement): void {
  const target = control.querySelector<HTMLElement>("button:not([disabled]), [role='button']:not([aria-disabled='true'])") ?? control;
  target.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, cancelable: true }));
  target.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
  target.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, cancelable: true }));
  target.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, cancelable: true }));
  target.click();
}

function dispatchGeminiEnter(composer: HTMLElement | HTMLTextAreaElement): void {
  composer.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true }));
  composer.dispatchEvent(new KeyboardEvent("keypress", { key: "Enter", code: "Enter", bubbles: true, cancelable: true }));
  composer.dispatchEvent(new KeyboardEvent("keyup", { key: "Enter", code: "Enter", bubbles: true, cancelable: true }));
}

async function waitForSubmittedPrompt(prompt: string, attempts: number, delayMs: number): Promise<boolean> {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (await isPromptSubmitted(prompt)) return true;
    await sleep(delayMs);
  }
  return false;
}

async function waitForGeminiUploadReady(jobId: string): Promise<void> {
  await report(jobId, "waiting_upload_ready");
  for (let attempt = 0; attempt < 120; attempt += 1) {
    const sendControl = findGeminiSendControl();
    if (sendControl && !isGeminiSendDisabled(sendControl)) return;
    await sleep(500);
  }
  throw new Error("Gemini image upload did not finish before timeout.");
}

function insertEditableText(composer: HTMLElement, prompt: string): void {
  selectEditableContents(composer);
  if (location.hostname.includes("gemini.google.com") && prompt.includes("\n")) {
    const lines = prompt.split("\n");
    let ok = true;
    for (let i = 0; i < lines.length; i += 1) {
      if (i > 0) {
        composer.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", shiftKey: true, bubbles: true, cancelable: true }));
        document.execCommand("insertLineBreak", false);
      }
      if (lines[i] && !document.execCommand("insertText", false, lines[i])) {
        ok = false;
        break;
      }
    }
    if (ok && (composer.textContent || "").trim()) return;
    selectEditableContents(composer);
  }
  if (!document.execCommand("insertText", false, prompt)) {
    composer.textContent = prompt;
    composer.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: prompt }));
  }
}

function fillPrompt(prompt: string): HTMLElement | HTMLTextAreaElement {
  const composer = findComposer();
  if (!composer) throw new Error("Composer was not found.");
  composer.focus();
  if (composer instanceof HTMLTextAreaElement) {
    composer.value = prompt;
    composer.dispatchEvent(new Event("input", { bubbles: true }));
  } else {
    insertEditableText(composer, prompt);
  }
  return composer;
}

function findComposer(): HTMLElement | HTMLTextAreaElement | null {
  return findVisibleElement<HTMLElement>('[contenteditable="true"][aria-label="Enter a prompt for Gemini"]') ||
    findVisibleElement<HTMLElement>("rich-textarea .ql-editor[role='textbox']") ||
    findVisibleElement<HTMLElement>('[contenteditable="true"][role="textbox"]') ||
    findVisibleElement<HTMLElement>('[contenteditable="true"]') ||
    findVisibleElement<HTMLTextAreaElement>("textarea");
}

function findSendButton(): HTMLButtonElement | null {
  const buttons = [...document.querySelectorAll<HTMLButtonElement>("button")];
  return buttons.find(button => {
    const label = `${button.innerText} ${button.ariaLabel ?? ""} ${button.title ?? ""}`;
    const testId = button.getAttribute("data-testid") ?? "";
    return isVisible(button) &&
      (/send|submit|发送/i.test(label) || testId.includes("send")) &&
      !/stop|microphone|麦克风/i.test(label) &&
      testId !== "stop-button";
  }) ?? null;
}

function hasOnlyResponseActionMenu(jobId: string): boolean {
  const assistant = findJobAssistant(jobId);
  if (!assistant) return false;
  const actions = [...assistant.querySelectorAll<HTMLButtonElement>('[aria-label="Response actions"] button')]
    .filter(isVisible);
  return actions.length === 1 && actions[0]?.getAttribute("aria-haspopup") === "menu";
}

function hasActiveGenerationControl(): boolean {
  return Boolean(findActiveGenerationControl());
}

function stopActiveGptGeneration(): boolean {
  const button = findActiveGenerationControl();
  if (!button || button.disabled || button.getAttribute("aria-disabled") === "true") return false;
  button.click();
  return true;
}

function findActiveGenerationControl(): HTMLButtonElement | null {
  return [...document.querySelectorAll<HTMLButtonElement>("button")].find(button => {
    const label = `${button.innerText} ${button.ariaLabel ?? ""} ${button.title ?? ""}`;
    return isVisible(button) && isGenerationStopControl(button.getAttribute("data-testid"), label);
  }) ?? null;
}

function findUploadMenuButton(): HTMLButtonElement | null {
  return [...document.querySelectorAll<HTMLButtonElement>("button")]
    .find(button => {
      const label = `${button.innerText} ${button.ariaLabel ?? ""} ${button.title ?? ""}`;
      return isVisible(button) && /upload and tools|上传/i.test(label);
    }) ?? null;
}

function selectEditableContents(element: HTMLElement): void {
  const range = document.createRange();
  range.selectNodeContents(element);
  const selection = getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
}

function findVisibleElement<T extends HTMLElement>(selector: string): T | null {
  return [...document.querySelectorAll<T>(selector)].find(isVisible) ?? null;
}

function isVisible(element: HTMLElement): boolean {
  const rect = element.getBoundingClientRect();
  const style = getComputedStyle(element);
  return rect.width > 0 &&
    rect.height > 0 &&
    style.display !== "none" &&
    style.visibility !== "hidden" &&
    style.opacity !== "0";
}

async function isPromptSubmitted(prompt: string): Promise<boolean> {
  const jobId = prompt.match(/JOB_ID:\s*([^\s]+)/)?.[1];
  return !jobId || Boolean(findJobUserTurn(jobId));
}

async function waitForPromptSubmitted(prompt: string): Promise<void> {
  const jobId = prompt.match(/JOB_ID:\s*([^\s]+)/)?.[1];
  if (!jobId) return;
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (findJobUserTurn(jobId)) return;
    await sleep(500);
  }
  throw new Error(`Prompt was filled but no submitted ${platformLabel()} user turn appeared.`);
}

async function sourceToFile(source: string, index: number): Promise<File> {
  const response = await fetch(source);
  const blob = await response.blob();
  const ext = blob.type.includes("jpeg") ? "jpg" : blob.type.includes("webp") ? "webp" : "png";
  return new File([blob], `source-${index + 1}.${ext}`, { type: blob.type || "image/png" });
}

async function collectImages(images: HTMLImageElement[]): Promise<CollectedImage[]> {
  const result = [];
  for (const [index, image] of images.entries()) {
    const { blob, acquisition } = await fetchBestImageBlob(image);
    const sourceId = imageKey(image);
    const sha256 = await sha256Blob(blob);
    const contentType = blob.type || "image/png";
    if (activeJob) {
      await traceJob(activeJob.id, "image_asset_collected", {
        index: index + 1,
        sourceId,
        acquisition,
        byteLength: blob.size,
        contentType,
        sha256
      });
    }
    result.push({
      index,
      sourceId,
      contentType,
      byteLength: blob.size,
      sha256,
      acquisition,
      dataUrl: await blobToDataUrl(blob)
    });
  }
  return result;
}

async function sha256Blob(blob: Blob): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
  return [...new Uint8Array(digest)].map(byte => byte.toString(16).padStart(2, "0")).join("");
}

// <img src> is often a resized/cropped preview render, not the original
// generated image. On Gemini specifically, the full-size asset is only
// reachable by actually clicking the page's own "Download full-sized
// image" button and letting background.ts capture the resulting browser
// download (that button exposes no fetchable URL at all — no href, no
// data-* attribute). There is no reliable fallback for Gemini: falling
// back to the cropped/downsized <img> source would silently ship a lower-
// quality image without any signal that the real download failed, so a
// failed capture here must fail the job instead of being masked.
//
// Doubao, like Gemini, exposes a per-image download action. The generated
// image URL is only a rendered page resource, so every requested output
// must go through that action. Do not fall back to fetch() here: that would
// make a task look successful while exporting a preview instead of the
// downloaded image.
//
// On GPT, by contrast, the rendered <img src> is the same
// /backend-api/estuary/content URL the Share-sheet's Download button uses
// (confirmed by inspecting both), so there's no quality difference between
// them — going through the real download flow is about parity with
// Gemini's approach, not fixing a quality bug. A failed capture here can
// safely fall back to the existing fetch(img.src) path instead of failing
// the job.
async function fetchBestImageBlob(image: HTMLImageElement): Promise<{
  blob: Blob;
  acquisition: "gpt_direct" | "gpt_share_sheet" | "gemini_download" | "doubao_download" | "element_url";
}> {
  if (activeJob?.platform === "gemini") {
    return { blob: await downloadGeminiFullSizeImage(image), acquisition: "gemini_download" };
  }
  if (activeJob?.platform === "doubao") {
    return { blob: await downloadDoubaoImage(image), acquisition: "doubao_download" };
  }
  if (activeJob?.platform === "gpt") {
    try {
      const blob = await fetchImageElementBlob(image);
      await debugLog("fetchBestImageBlob:gpt direct image fetch succeeded", { sourceId: imageKey(image), size: blob.size, type: blob.type });
      return { blob, acquisition: "gpt_direct" };
    } catch (error) {
      await debugLog("fetchBestImageBlob:gpt direct image fetch failed, trying share sheet", { sourceId: imageKey(image), error: String(error) });
    }
    try {
      const blob = await downloadGptFullSizeImage(image);
      await debugLog("fetchBestImageBlob:gpt share sheet download succeeded", { sourceId: imageKey(image), size: blob.size, type: blob.type });
      return { blob, acquisition: "gpt_share_sheet" };
    } catch (error) {
      await debugLog("fetchBestImageBlob:gpt share sheet download failed, falling back", { sourceId: imageKey(image), error: String(error) });
    }
  }

  return { blob: await fetchImageElementBlob(image), acquisition: "element_url" };
}

async function fetchImageElementBlob(image: HTMLImageElement): Promise<Blob> {
  for (const source of imageCandidates(image)) {
    try {
      const response = await fetch(source);
      if (!response.ok && !source.startsWith("blob:") && !source.startsWith("data:")) continue;
      const blob = await response.blob();
      if (blob.size > 0) return blob;
    } catch {
      // try the next candidate
    }
  }
  const response = await fetch(image.currentSrc || image.src);
  const blob = await response.blob();
  if (blob.size === 0) throw new Error("Image element source returned an empty response.");
  return blob;
}

// A programmatic HTMLElement.click() does not carry the browser's
// "transient user activation" that these download handlers apparently
// require to actually trigger a save-to-disk (observed empirically on
// Gemini: it reliably works for the first image in a tab but
// intermittently — and increasingly, for later images — times out with no
// browser download ever starting, despite the click event visibly reaching
// the button). A synthetic click can't manufacture that activation; only an
// OS-level input event can, which content scripts have no access to.
// background.ts uses chrome.debugger (the same CDP the reference Electron
// implementation relies on) to dispatch a trusted mouse click at the given
// on-screen point instead — that's why this hands off coordinates rather
// than clicking directly.
//
// A plain chrome.runtime.sendMessage() only resolves once background.ts has
// finished the ENTIRE capture (including waiting for the download to
// complete) — there's no way to tell from it when background's
// chrome.downloads.onCreated listener actually got armed. Requesting the
// click immediately after firing sendMessage() would race that listener
// attaching (message delivery to the service worker is never synchronous),
// risking the resulting download firing before anyone is listening for it.
// A long-lived port gets background to explicitly ack "listening now"
// before asking it to click, then deliver the final result as a second
// message once the download has actually been captured.
async function requestTrustedClickDownload(
  measure: () => { x: number; y: number } | null,
  failureLabel: string
): Promise<Blob> {
  const firstPoint = measure();
  if (!firstPoint) throw new Error(`${failureLabel}: 下载按钮在视口里没有可见位置。`);
  return new Promise((resolve, reject) => {
    const port = chrome.runtime.connect({ name: "image-download-capture" });
    let settled = false;
    const finishOk = (blob: Blob) => {
      if (settled) return;
      settled = true;
      port.disconnect();
      resolve(blob);
    };
    const finishError = (message: string) => {
      if (settled) return;
      settled = true;
      port.disconnect();
      reject(new Error(message));
    };

    port.onMessage.addListener((message: { type: string; ok?: boolean; contentType?: string; base64?: string; error?: string }) => {
      if (message.type === "NEED_DOWNLOAD_POINT") {
        // chrome.debugger 一挂上就会多出调试提示栏，视口高度变了，attach 之前量的坐标会偏；
        // 所以 background 挂好之后回一个 NEED_DOWNLOAD_POINT，我们在这个视口状态下现量。
        port.postMessage({ type: "DOWNLOAD_POINT", point: measure() ?? firstPoint });
        return;
      }
      if (message.type === "RESULT") {
        if (message.ok && message.contentType && message.base64) {
          finishOk(base64ToBlob(message.base64, message.contentType));
        } else {
          finishError(message.error || `${failureLabel} failed for an unknown reason.`);
        }
      }
    });
    port.onDisconnect.addListener(() => {
      finishError("Connection to the extension background script was lost before the download completed.");
    });
    port.postMessage({ type: "REQUEST_IMAGE_DOWNLOAD", point: firstPoint });
  });
}

// 豆包视频卡片的下载按钮只在鼠标真的悬停在卡片上时才出现，而 debugger 一 attach
// 又会因为调试提示栏改变视口高度，让 attach 之前量的坐标失效。所以把「量坐标」这一步
// 交给 background：它先用 CDP 把真实指针挪到卡片上，再回一个 HOVER_READY，
// 我们在那个状态下现场找按钮、回传坐标，最后由它在同一次 attach 里点下去。
async function requestHoverClickDownload(
  hoverPoint: { x: number; y: number },
  measureClickPoint: () => Promise<{ x: number; y: number } | null>,
  failureLabel: string,
  timeoutMs?: number
): Promise<Blob> {
  return new Promise((resolve, reject) => {
    const port = chrome.runtime.connect({ name: "image-download-capture" });
    let settled = false;
    const finishOk = (blob: Blob) => {
      if (settled) return;
      settled = true;
      port.disconnect();
      resolve(blob);
    };
    const finishError = (message: string) => {
      if (settled) return;
      settled = true;
      port.disconnect();
      reject(new Error(message));
    };

    port.onMessage.addListener((message: { type: string; ok?: boolean; contentType?: string; base64?: string; error?: string }) => {
      if (message.type === "HOVER_READY") {
        void measureClickPoint()
          .then(point => port.postMessage({ type: "CLICK_AT", point }))
          .catch(() => port.postMessage({ type: "CLICK_AT", point: null }));
        return;
      }
      if (message.type === "RESULT") {
        if (message.ok && message.contentType && message.base64) {
          finishOk(base64ToBlob(message.base64, message.contentType));
        } else {
          finishError(message.error || `${failureLabel} failed for an unknown reason.`);
        }
      }
    });
    port.onDisconnect.addListener(() => {
      finishError("Connection to the extension background script was lost before the download completed.");
    });
    port.postMessage({ type: "REQUEST_HOVER_DOWNLOAD", hoverPoint, timeoutMs });
  });
}

function elementCenterPoint(element: HTMLElement): { x: number; y: number } | null {
  element.scrollIntoView({ block: "center", inline: "center" });
  return elementViewportPoint(element);
}

// 已经悬停/已经滚到位时只量不滚：scrollIntoView 会把元素挪到指针底下之外去。
function elementViewportPoint(element: HTMLElement): { x: number; y: number } | null {
  const rect = element.getBoundingClientRect();
  if (rect.width === 0 || rect.height === 0) return null;
  return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
}

async function downloadGeminiFullSizeImage(image: HTMLImageElement): Promise<Blob> {
  const button = findGeminiDownloadButton(image);
  const overflowButton = button ? null : findGeminiImageOverflowButton(image);
  if (!button && !overflowButton) {
    throw new Error("Gemini's \"Download full-sized image\" button was not found for this image.");
  }
  const hoverPoint = elementCenterPoint(image);
  if (!hoverPoint) throw new Error("Gemini's generated image has no on-screen position to hover.");
  if (activeJob) {
    await traceJob(activeJob.id, "gemini_download_button_found", {
      sourceId: imageKey(image),
      button: describeNodeForTrace((button ?? overflowButton)!),
      viaOverflowMenu: Boolean(overflowButton),
      hoverPoint
    });
  }

  return requestHoverClickDownload(
    hoverPoint,
    async () => {
      if (button) {
        const point = await waitUntilTruthy(() => {
          const hoveredButton = findGeminiDownloadButton(image);
          return hoveredButton && isVisible(hoveredButton) ? elementViewportPoint(hoveredButton) : null;
        }, 5_000);
        if (!point && activeJob) {
          await traceJob(activeJob.id, "gemini_download_button_not_visible_after_hover", {
            sourceId: imageKey(image),
            button: findGeminiDownloadButton(image) ? describeNodeForTrace(findGeminiDownloadButton(image)!) : null
          });
        }
        return point;
      }

      const menuBtn = await waitUntilTruthy(() => {
        const btn = findGeminiImageOverflowButton(image);
        return btn && isPresentInLayout(btn) ? btn : null;
      }, 5_000);
      if (!menuBtn) return null;
      menuBtn.click();
      const menuItemPoint = await waitUntilTruthy(() => {
        const item = findGeminiDownloadMenuItem();
        return item && isVisible(item) ? elementViewportPoint(item) : null;
      }, 5_000);
      if (!menuItemPoint && activeJob) {
        await traceJob(activeJob.id, "gemini_download_menu_item_not_found", {
          sourceId: imageKey(image),
          overlayItems: findGeminiOverlayItems().map(el => elementAccessibleLabel(el).slice(0, 60))
        });
      }
      return menuItemPoint;
    },
    "Gemini full-size image download",
    GEMINI_IMAGE_DOWNLOAD_CAPTURE_TIMEOUT_MS
  );
}


// 预览没打开 / 按钮认错时把图片周围那一圈记进日志：图片祖先链、祖先里的按钮、
// 全页命中的下载图标及其坐标，据此判断是「点图片没开预览」还是「选择器抓到了页头图标」。
async function probeDoubaoImagePreview(image: HTMLImageElement, reason: string): Promise<void> {
  try {
    const chain: string[] = [];
    let node: HTMLElement | null = image;
    for (let depth = 0; node && depth < 6; depth += 1) {
      chain.push(`${node.tagName.toLowerCase()}.${(node.className || "").toString().slice(0, 40)}`);
      const buttons = [...node.querySelectorAll<HTMLElement>("button,[role='button'],a")]
        .filter(isVisible)
        .slice(0, 6)
        .map(element => `${elementLabel(element).slice(0, 12)}@${Math.round(element.getBoundingClientRect().x)},${Math.round(element.getBoundingClientRect().y)}`);
      if (buttons.length) chain.push(`  btn:${buttons.join(" | ")}`);
      node = node.parentElement;
    }
    const iconHits = [...document.querySelectorAll<HTMLElement>("button,[role='button'],a")]
      .filter(isPresentInLayout)
      .filter(hasDoubaoDownloadIcon)
      .slice(0, 6)
      .map(element => {
        const rect = element.getBoundingClientRect();
        return `${elementLabel(element).slice(0, 12)}@${Math.round(rect.x)},${Math.round(rect.y)}`;
      });
    await debugLog("doubaoImagePreviewProbe", {
      reason,
      href: location.href,
      previewOpen: isDoubaoImagePreviewOpen(),
      markerCount: document.querySelectorAll(DOUBAO_PREVIEW_MARKER_SELECTOR).length,
      imageSrc: (image.currentSrc || image.src || "").slice(0, 120),
      chain,
      iconHits,
      dialogs: [...document.querySelectorAll<HTMLElement>("[role='dialog']")].filter(isVisible).length
    });
  } catch {
    // 诊断失败不影响主流程报错
  }
}

// 豆包 Seedream 5.5 起，生图原图是 HEIC（URL 结尾 ~tplv-…-image_raw.heic）。
// 一旦浏览器解不出画面（没有 HEVC 解码器、图还没 load 完、或者豆包自己把卡片
// 画成占位符），<img> 就处在 naturalWidth=0 的状态：点它开不出预览，
// 「预览 → 下载按钮」这条路整条断掉（表现就是
// "Timed out waiting for the download to start."）。
// 但那条签名 URL 本身带 x-expires、可以直接下，字节就是同一张原图，
// 所以解不出画面的图改走直取，HEIC 由本地服务在落盘前转成 png/jpeg。
async function fetchDoubaoMediaBlob(image: HTMLImageElement, reason: string): Promise<Blob> {
  const imageUrl = image.currentSrc || image.src;
  if (!/^https?:/i.test(imageUrl)) throw new Error(`豆包图片地址不可直取：${imageUrl.slice(0, 60)}`);
  const media = await chrome.runtime.sendMessage({ type: "FETCH_MEDIA", url: imageUrl }) as
    | { ok?: boolean; base64?: string; contentType?: string; error?: string }
    | undefined;
  if (activeJob) {
    const timing = performance.getEntriesByName(imageUrl).at(-1) as PerformanceResourceTiming | undefined;
    await traceJob(activeJob.id, "doubao_download_probe", {
      reason,
      path: imageUrl.split("?")[0]?.split("~").at(-1),
      naturalWidth: image.naturalWidth,
      naturalHeight: image.naturalHeight,
      complete: image.complete,
      responseStatus: timing?.responseStatus,
      fetchOk: media?.ok,
      fetchError: media?.error,
      contentType: media?.contentType,
      signature: media?.base64?.slice(0, 28),
      candidateTypes: [...(image.closest("picture")?.querySelectorAll("source") ?? [])].map(source => ({
        type: source.type,
        path: source.srcset.split("?")[0]?.split("~").at(-1)
      }))
    });
  }
  if (!media?.ok || !media.base64) {
    throw new Error(`豆包图片直取失败：${media?.error ?? "unknown"}`);
  }
  return base64ToBlob(media.base64, media.contentType || "image/jpeg");
}

async function downloadDoubaoImageFromPreview(image: HTMLImageElement): Promise<Blob> {
  image.scrollIntoView({ block: "center", inline: "center" });
  image.click();
  // 必须「预览真的开了」再找按钮：预览没开时页面上仍有下载图标（顶栏入口），
  // 点到它不会有任何下载，只会白白等满 30 秒。
  const saveButton = await waitUntilTruthy(
    () => (isDoubaoImagePreviewOpen() ? findDoubaoPreviewSaveButton() : null),
    10_000
  );
  await debugLog("findDoubaoPreviewSaveButton", {
    found: Boolean(saveButton),
    previewOpen: isDoubaoImagePreviewOpen(),
    byIcon: saveButton ? hasDoubaoDownloadIcon(saveButton) : false
  });
  if (!saveButton) {
    await probeDoubaoImagePreview(image, isDoubaoImagePreviewOpen() ? "save_button_missing" : "preview_not_open");
    throw new Error(
      isDoubaoImagePreviewOpen()
        ? "Doubao's image preview save button was not found."
        : "Doubao's image preview did not open (the image itself may be undecodable)."
    );
  }

  try {
    const point = elementCenterPoint(saveButton);
    await debugLog("doubaoPreviewSaveButtonPoint", { point });
    if (!point) throw new Error("Doubao's image preview save button has no on-screen position to click.");
    const blob = await requestTrustedClickDownload(() => {
      const measured = elementViewportPoint(saveButton);
      const hit = measured && document.elementFromPoint(measured.x, measured.y);
      if (activeJob) void traceJob(activeJob.id, "doubao_click_probe", {
        measured, width: innerWidth, height: innerHeight,
        button: describeNodeForTrace(saveButton),
        hit: hit?.getAttribute("class"),
        matches: Boolean(hit && saveButton.contains(hit)),
        ancestor: elementClassName(saveButton.parentElement!),
        imageLoaded: [...document.images].filter(img => (img.currentSrc || img.src).includes("rc_gen_image")).slice(-5)
          .map(img => ({ width: img.naturalWidth, height: img.naturalHeight, complete: img.complete }))
      });
      return measured;
    }, "Doubao image download");
    await debugLog("fetchBestImageBlob:doubao real download succeeded", { size: blob.size, type: blob.type });
    return blob;
  } finally {
    closeDoubaoImagePreview();
  }
}

async function downloadDoubaoImage(image: HTMLImageElement): Promise<Blob> {
  // 解不出画面（HEIC）：预览这条路必然失败，别浪费 10 秒，直接取原图。
  if (!isDecodableImage(image)) {
    return fetchDoubaoMediaBlob(image, "undecodable_image");
  }
  try {
    return await downloadDoubaoImageFromPreview(image);
  } catch (error) {
    // 预览没开 / 按钮认错 / 下载没起来：还有签名 URL 可用，别让整单失败。
    try {
      return await fetchDoubaoMediaBlob(image, `preview_failed: ${String(error).slice(0, 120)}`);
    } catch (fallbackError) {
      throw new Error(
        `豆包图片下载失败：预览下载（${String(error)}）与直取原图（${String(fallbackError)}）都没成功。`
      );
    }
  }
}

// 豆包视频卡片：完成的视频渲染成一张封面图 + 播放按钮，真正的 <video>（xgplayer）
// 只在鼠标悬停时才挂载，下载入口也只在悬停后出现。整卡的选择器是 block-video-<hash>，
// hash 每次发版都会变，所以只匹配前缀。
const DOUBAO_VIDEO_CARD_SELECTOR = "[class*='block-video-']";
const DOUBAO_VIDEO_HOVER_GROUP_SELECTOR = "[class*='video-hover-button-group-']";

function findDoubaoVideoCards(root: ParentNode): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(DOUBAO_VIDEO_CARD_SELECTOR)]
    .filter(card => isPresentInLayout(card))
    // 生成中的占位卡没有封面图，只有出了封面才算真的有产物。
    .filter(card => Boolean(card.querySelector("img[class*='cover-']")));
}

// Gemini 的视频产物是一个内嵌 <video> 的播放卡片：生成中只有进度占位，
// 拿到 src 才算真的有产物。整卡的 class 每次发版都会变，所以从 <video> 往上找容器。
const GEMINI_VIDEO_CONTAINER_SELECTOR = "video-player,generated-video,[data-test-id*='video'],[class*='video-player']";

function findGeminiVideoCards(root: ParentNode): HTMLElement[] {
  const cards = [...root.querySelectorAll<HTMLVideoElement>("video")]
    .filter(video => isPresentInLayout(video))
    .filter(video => Boolean(video.currentSrc || video.getAttribute("src") || video.querySelector("source[src]")))
    .map(video => video.closest<HTMLElement>(GEMINI_VIDEO_CONTAINER_SELECTOR) ?? video.parentElement ?? video);
  // 两个 <video> 落在同一个容器里时只算一张卡。
  return cards.filter((card, index) => cards.indexOf(card) === index);
}

function findJobScopedVideoCards(jobId: string, platform: JobPlatform): HTMLElement[] {
  const scope = findJobConversationScope(jobId);
  if (!scope) return [];

  const cards = platform === "gemini" ? findGeminiVideoCards(document) : findDoubaoVideoCards(document);
  return cards.filter(card =>
    !scope.user.contains(card) &&
    isAfter(card, scope.user) && (!scope.nextUser || isBefore(card, scope.nextUser))
  );
}

async function collectVideos(cards: HTMLElement[]): Promise<CollectedVideo[]> {
  const isGemini = activeJob?.platform === "gemini";
  const result: CollectedVideo[] = [];
  for (const [index, card] of cards.entries()) {
    const { blob, acquisition } = isGemini
      ? { blob: await downloadGeminiVideo(card), acquisition: "gemini_video_download" as const }
      : await downloadDoubaoVideo(card);
    // 从 Downloads 读回来的文件如果扩展名认不出来会是 application/octet-stream，
    // 直接用它会让 background 按图片规则存成 .png，所以非视频类型统一按 mp4 记。
    const contentType = blob.type.startsWith("video/") ? blob.type : "video/mp4";
    const sha256 = await sha256Blob(blob);
    const sourceId = card.querySelector<HTMLImageElement>("img[class*='cover-']")?.currentSrc || `video-${index + 1}`;
    if (activeJob) {
      await traceJob(activeJob.id, "video_asset_collected", {
        index: index + 1,
        sourceId,
        acquisition,
        byteLength: blob.size,
        contentType,
        sha256
      });
    }
    result.push({
      index,
      sourceId,
      contentType,
      byteLength: blob.size,
      sha256,
      acquisition,
      dataUrl: await blobToDataUrl(blob)
    });
  }
  return result;
}

// Gemini 视频卡片：mp4 在 Google 的 CDN 上，<video> 的 src 可能是 https 直链，
// 也可能是页面自己造的 blob:。直链优先（少了量坐标、可信点击这些会飘的环节），
// 取不到才退回「点卡片上的下载入口 + chrome.downloads 捕获」这条和图片一致的老路。
async function downloadGeminiVideo(card: HTMLElement): Promise<Blob> {
  const direct = await fetchGeminiVideoBySource(card);
  if (direct) return direct;

  const action = await waitForGeminiVideoDownloadAction(card, 10_000);
  await debugLog("findGeminiVideoDownloadAction", { found: Boolean(action) });
  if (!action) {
    if (activeJob) await traceJob(activeJob.id, "gemini_video_card_probe", describeGeminiVideoCard(card));
    throw new Error("Gemini 视频卡片的下载入口未找到。");
  }

  await sleep(300);
  const point = elementCenterPoint(action);
  await debugLog("geminiVideoDownloadActionPoint", { point, action: describeNodeForTrace(action) });
  if (!point) throw new Error("Gemini 视频下载按钮没有可点击的屏幕坐标。");
  const measureVideoAction = () => elementViewportPoint(action);
  const blob = await requestTrustedClickDownload(measureVideoAction, "Gemini video download");
  if (blob.size === 0) throw new Error("Gemini 视频下载得到的是空文件。");
  return blob;
}

async function fetchGeminiVideoBySource(card: HTMLElement): Promise<Blob | null> {
  const src = await waitUntilTruthy(() => {
    const video = card.querySelector("video") ?? (card instanceof HTMLVideoElement ? card : null);
    const candidate = video?.currentSrc || video?.getAttribute("src") ||
      video?.querySelector("source[src]")?.getAttribute("src") || "";
    return candidate || null;
  }, 6_000);
  const described = src ? describeMediaUrl(src) : null;
  await debugLog("geminiVideoSource", { found: Boolean(src), scheme: src?.split(":")[0] ?? null, ...described });
  if (!src) return null;

  // blob: 是页面自己造的地址，同源，内容脚本能直接 fetch；
  // 但走 MSE 播放时它指向 MediaSource 而不是 Blob，fetch 会直接抛，那就退回下载按钮。
  const blob = src.startsWith("blob:") ? await fetchBlobUrl(src) : await fetchMediaThroughBackground(src);
  if (!blob || blob.size === 0) return null;
  if (activeJob) {
    await traceJob(activeJob.id, "gemini_video_direct_source_used", { ...described, byteLength: blob.size });
  }
  return blob;
}

async function fetchBlobUrl(src: string): Promise<Blob | null> {
  try {
    const response = await fetch(src);
    if (!response.ok) return null;
    const blob = await response.blob();
    return blob.type.startsWith("video/") ? blob : new Blob([await blob.arrayBuffer()], { type: "video/mp4" });
  } catch (error) {
    await debugLog("geminiVideoBlobFetchFailed", { error: String(error) });
    return null;
  }
}

// 卡片上的下载入口有两种形态：直接一个下载按钮，或者藏在「More options」菜单里。
// 先找现成的按钮，没有就点一次卡片上的菜单按钮，再去浮层里找。
const GEMINI_VIDEO_DOWNLOAD_LABEL_PATTERN = /download|save video|下载|保存视频/i;

function geminiVideoActionScope(card: HTMLElement): HTMLElement {
  return card.closest<HTMLElement>("message-content,model-response,response-container,[class*='response-container']") ??
    card.parentElement ??
    card;
}

function geminiVideoActionCandidates(card: HTMLElement): HTMLElement[] {
  return [...geminiVideoActionScope(card).querySelectorAll<HTMLElement>("button,[role='button'],a")]
    .filter(isPresentInLayout);
}

function findGeminiVideoDownloadAction(card: HTMLElement): HTMLElement | null {
  const inOverlay = findGeminiOverlayItems()
    .find(item => GEMINI_VIDEO_DOWNLOAD_LABEL_PATTERN.test(elementAccessibleLabel(item)));
  if (inOverlay) return inOverlay;
  return geminiVideoActionCandidates(card)
    .find(element => GEMINI_VIDEO_DOWNLOAD_LABEL_PATTERN.test(elementAccessibleLabel(element))) ?? null;
}

function findGeminiVideoMoreButton(card: HTMLElement): HTMLElement | null {
  return geminiVideoActionCandidates(card).find(element =>
    /more options|more actions|更多/i.test(elementAccessibleLabel(element)) ||
    element.getAttribute("aria-haspopup") === "menu") ?? null;
}

async function waitForGeminiVideoDownloadAction(card: HTMLElement, timeoutMs: number): Promise<HTMLElement | null> {
  const deadline = Date.now() + timeoutMs;
  let openedMenu = false;
  while (Date.now() < deadline) {
    const action = findGeminiVideoDownloadAction(card);
    if (action) return action;
    if (!openedMenu) {
      const more = findGeminiVideoMoreButton(card);
      if (more) {
        openedMenu = true;
        await debugLog("geminiVideoMoreButtonClicked", { button: describeNodeForTrace(more) });
        more.click();
      }
    }
    await sleep(300);
  }
  return findGeminiVideoDownloadAction(card);
}

// 找不到下载入口时把卡片周围的可点击元素记进 trace，改选择器时不用靠猜。
function describeGeminiVideoCard(card: HTMLElement): Record<string, unknown> {
  const video = card.querySelector("video") ?? (card instanceof HTMLVideoElement ? card : null);
  return {
    cardTag: card.tagName.toLowerCase(),
    cardClass: elementClassName(card).slice(0, 120),
    hasVideoElement: Boolean(video),
    srcScheme: (video?.currentSrc || video?.getAttribute("src") || "").split(":")[0] || null,
    clickable: geminiVideoActionCandidates(card).slice(0, 24)
      .map(element => `${describeNodeForTrace(element)}|${elementAccessibleLabel(element).slice(0, 32)}`),
    overlayItems: findGeminiOverlayItems().slice(0, 16).map(item => elementLabel(item).slice(0, 32))
  };
}

async function fetchMediaThroughBackground(src: string): Promise<Blob | null> {
  const response = await chrome.runtime.sendMessage({ type: "FETCH_MEDIA", url: src }) as
    { ok?: boolean; contentType?: string; base64?: string; error?: string } | undefined;
  if (!response?.ok || !response.base64) {
    await debugLog("geminiVideoSourceFetchFailed", { error: response?.error ?? "no_response" });
    return null;
  }
  const contentType = response.contentType?.startsWith("video/") ? response.contentType : "video/mp4";
  return base64ToBlob(response.base64, contentType);
}

// mp4 本体在 ByteDance 的 CDN 上（例如 v26-default.douyin.com），地址是 hover 出来的
// <video> 上那条带签名的临时直链：页面里 fetch 会被 CORS 拦，但 background 配了
// host 权限就能直接取，所以优先走直链，取不到才退回「页面自己下载 + chrome.downloads
// 捕获」这条和图片、Gemini 一致的老路。
//
async function downloadDoubaoVideo(card: HTMLElement): Promise<DownloadedVideo> {
  // 先悬停拿一条带签名的直链，省掉后面再悬停一遍。
  const source = await readDoubaoVideoSource(card);

  // 直链是带签名的临时地址，页面里 fetch 会被 CORS 拦，但 background 有对应 host 权限，
  // 能直接取字节。这条路比「量坐标 → 可信点击 → 捕获 chrome.downloads」少了一堆会飘的
  // 环节，取不到（例如 MSE 播放时 src 是 blob:）才退回点下载按钮那条路。
  const direct = source ? await fetchDoubaoVideoBySource(source) : null;
  if (direct) return { blob: direct, acquisition: "doubao_video_download" };

  const hoverPoint = elementCenterPoint(card);
  if (!hoverPoint) throw new Error("豆包视频卡片没有可悬停的屏幕坐标。");
  await sleep(200);

  let blob: Blob;
  {
    blob = await requestHoverClickDownload(hoverPoint, async () => {
      // 到这里真实指针已经压在卡片上，悬停条才真的出现，坐标也只有这时候量才是准的。
      hoverDoubaoVideoCard(card);
      const action = await waitForDoubaoVideoDownloadAction(card, 8_000);
      await debugLog("findDoubaoVideoDownloadAction", { found: Boolean(action) });
      if (!action) {
        if (activeJob) {
          await traceJob(activeJob.id, "doubao_video_card_probe", describeDoubaoVideoCard(card));
        }
        return null;
      }
      // scrollIntoView 会把卡片挪走、把指针甩出悬停区，所以这里只量不滚。
      const point = elementViewportPoint(action);
      // 上一轮就是「按钮找到了、点了、但没有任何下载开始」，所以要知道这个坐标上
      // 最顶层到底是不是这个按钮 —— 如果被播放器蒙层盖住，可信点击就打在蒙层上了。
      const hit = point ? document.elementFromPoint(point.x, point.y) : null;
      await debugLog("doubaoVideoDownloadActionPoint", {
        point,
        action: describeNodeForTrace(action),
        hit: hit instanceof HTMLElement ? describeNodeForTrace(hit) : null,
        hitIsAction: Boolean(hit && (action.contains(hit) || hit.contains(action)))
      });
      return point;
    }, "Doubao video download");
  }

  await debugLog("downloadDoubaoVideo succeeded", { size: blob.size, type: blob.type });
  if (blob.size === 0) throw new Error("豆包视频下载得到的是空文件。");
  return { blob, acquisition: "doubao_video_download" };
}

// 悬停后 xgplayer 会把 <video> 挂上来，地址是带签名的临时直链，background 拿它取字节。
async function readDoubaoVideoSource(card: HTMLElement): Promise<{ src: string } | null> {
  const video = await waitUntilTruthy(() => {
    // <video> 只在悬停时才挂上来，每轮都补一次合成悬停。
    hoverDoubaoVideoCard(card);
    const element = card.querySelector("video");
    const candidate = element?.currentSrc || element?.getAttribute("src") || "";
    return element && candidate.startsWith("http") ? element : null;
  }, 6_000);
  if (!video) {
    await debugLog("doubaoVideoSource", { found: false });
    return null;
  }
  const src = video.currentSrc || video.getAttribute("src") || "";
  await debugLog("doubaoVideoSource", { found: true, ...describeMediaUrl(src) });
  return { src };
}

async function fetchDoubaoVideoBySource(source: { src: string }): Promise<Blob | null> {
  const described = describeMediaUrl(source.src);
  const response = await chrome.runtime.sendMessage({ type: "FETCH_MEDIA", url: source.src }) as
    { ok?: boolean; contentType?: string; base64?: string; error?: string } | undefined;
  if (!response?.ok || !response.base64) {
    await debugLog("doubaoVideoSourceFetchFailed", { error: response?.error ?? "no_response" });
    return null;
  }
  const contentType = response.contentType?.startsWith("video/") ? response.contentType : "video/mp4";
  const blob = base64ToBlob(response.base64, contentType);
  await debugLog("doubaoVideoSourceFetched", { size: blob.size, type: blob.type });
  if (blob.size === 0) return null;
  if (activeJob) {
    await traceJob(activeJob.id, "doubao_video_direct_source_used", { ...described, byteLength: blob.size });
  }
  return blob;
}

// 只记域名和路径，签名参数不进日志。
function describeMediaUrl(raw: string): Record<string, unknown> {
  try {
    const url = new URL(raw);
    return { host: url.host, path: url.pathname.slice(0, 120) };
  } catch {
    return { host: null, path: null };
  }
}


async function waitForDoubaoVideoDownloadAction(card: HTMLElement, timeoutMs: number): Promise<HTMLElement | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    // 卡片可能刚重新挂载，每轮都补一次合成悬停事件（React 的 onMouseEnter 吃这个）。
    hoverDoubaoVideoCard(card);
    const action = findDoubaoVideoDownloadAction(card);
    if (action) return action;
    await sleep(300);
  }
  return findDoubaoVideoDownloadAction(card);
}

// 卡片是靠 React 的 onMouseEnter 挂播放器和悬停条的，合成事件就够；
// 但必须带上 clientX/clientY，否则组件按 (0,0) 判断指针位置会立刻又收起来。
function hoverDoubaoVideoCard(card: HTMLElement): void {
  const rect = card.getBoundingClientRect();
  const init = {
    bubbles: true,
    cancelable: true,
    clientX: rect.left + rect.width / 2,
    clientY: rect.top + rect.height / 2
  };
  card.dispatchEvent(new PointerEvent("pointerover", init));
  card.dispatchEvent(new MouseEvent("mouseover", init));
  card.dispatchEvent(new PointerEvent("pointerenter", { ...init, bubbles: false }));
  card.dispatchEvent(new MouseEvent("mouseenter", { ...init, bubbles: false }));
  card.dispatchEvent(new PointerEvent("pointermove", init));
  card.dispatchEvent(new MouseEvent("mousemove", init));
}

// 悬停条里的按钮没有 aria-label / title / 文案，主要靠下载图标的 path 认；
// 图标 path 每次发版都可能换，所以再兜两层：图片预览那条下载图标，以及 class/outerHTML
// 里带 download/保存 字样的小图标按钮（限定 ≤64px 且自带 svg，避免选中整张卡片）。
const DOUBAO_VIDEO_ACTION_MAX_SIZE_PX = 64;

function findDoubaoVideoDownloadAction(card: HTMLElement): HTMLElement | null {
  const scopes = [
    ...card.querySelectorAll<HTMLElement>(DOUBAO_VIDEO_HOVER_GROUP_SELECTOR),
    card
  ].filter(isPresentInLayout);

  for (const scope of scopes) {
    const candidates = [...scope.querySelectorAll<HTMLElement>("*")]
      .filter(isDoubaoVideoActionCandidate)
      .filter(element =>
        hasDoubaoVideoDownloadIcon(element) ||
        hasDoubaoDownloadIcon(element) ||
        isDoubaoDownloadControl(element));
    // 取最内层命中，否则包着整条悬停条的祖先会先按 document order 被选中。
    const innermost = candidates.find(element => !candidates.some(other => other !== element && element.contains(other)));
    if (innermost) return innermost.closest<HTMLElement>("button,[role='button']") ?? innermost;
  }
  return null;
}

function isDoubaoVideoActionCandidate(element: HTMLElement): boolean {
  if (!element.querySelector("svg")) return false;
  if (!isPresentInLayout(element)) return false;
  const rect = element.getBoundingClientRect();
  return rect.width <= DOUBAO_VIDEO_ACTION_MAX_SIZE_PX && rect.height <= DOUBAO_VIDEO_ACTION_MAX_SIZE_PX;
}

// 找不到下载按钮时把卡片里的可点击元素和图标 path 记进 trace，
// 下次改选择器就不用再靠猜（和确认按钮那次用的是同一套办法）。
function describeDoubaoVideoCard(card: HTMLElement): Record<string, unknown> {
  const nodes = [...card.querySelectorAll<HTMLElement>("*")];
  return {
    cardClass: elementClassName(card).slice(0, 120),
    nodeCount: nodes.length,
    hasVideoElement: Boolean(card.querySelector("video")),
    hoverGroups: nodes.filter(node => node.matches(DOUBAO_VIDEO_HOVER_GROUP_SELECTOR)).map(describeNodeForTrace),
    iconNodes: nodes.filter(node => node.matches(":has(> svg)")).slice(0, 20).map(describeNodeForTrace),
    clickable: nodes.filter(node => isPresentInLayout(node) && isLikelyClickable(node)).slice(0, 20).map(describeNodeForTrace),
    svgPaths: [...card.querySelectorAll("svg path")].slice(0, 20).map(path => (path.getAttribute("d") ?? "").slice(0, 28))
  };
}

function describeNodeForTrace(element: HTMLElement): string {
  const rect = element.getBoundingClientRect();
  const style = getComputedStyle(element);
  return [
    element.tagName.toLowerCase(),
    elementClassName(element).slice(0, 48),
    `${Math.round(rect.width)}x${Math.round(rect.height)}@${Math.round(rect.x)},${Math.round(rect.y)}`,
    `op=${style.opacity}`,
    `vis=${style.visibility}`,
    `cur=${style.cursor}`
  ].filter(Boolean).join("|");
}

function elementClassName(element: Element): string {
  return typeof element.className === "string" ? element.className : String(element.getAttribute("class") ?? "");
}

// GPT has no direct "download" affordance on the image itself — the only
// path is opening the Share sheet (a normal, non-download UI action that a
// synthetic click handles fine) and then trusted-clicking the "Download"
// option inside it, which is the actual download trigger and therefore
// needs the same chrome.debugger treatment as Gemini's button.
async function downloadGptFullSizeImage(image: HTMLImageElement): Promise<Blob> {
  const shareButton = findGptShareButton(image);
  await debugLog("findGptShareButton", { found: Boolean(shareButton) });
  if (!shareButton) throw new Error("ChatGPT's \"Share this image\" button was not found for this image.");
  shareButton.click();

  const dialog = await waitUntilTruthy(() => findVisibleElement<HTMLElement>("[role='dialog'][aria-description='Share sheet']"), 5_000);
  await debugLog("shareDialog", { found: Boolean(dialog) });
  if (!dialog) throw new Error("ChatGPT's share sheet did not open.");
  try {
    const downloadButton = await waitUntilTruthy(() => findGptShareSheetDownloadButton(dialog), 5_000);
    await debugLog("shareSheetDownloadButton", { found: Boolean(downloadButton) });
    if (!downloadButton) throw new Error("ChatGPT's share sheet \"Download\" button was not found.");
    // The share sheet is a Radix-style modal that animates in (opacity/
    // transform transition on mount); a coordinate read immediately after
    // the button is first found in the DOM can be stale by the time the
    // click actually dispatches (chrome.debugger.attach() alone can take
    // long enough for that transition to still be moving). Give it a beat
    // to settle, then re-measure right before dispatching.
    await sleep(400);
    const point = elementCenterPoint(downloadButton);
    await debugLog("downloadButtonPoint", { point });
    if (!point) throw new Error("ChatGPT's share sheet \"Download\" button has no on-screen position to click.");
    const blob = await requestTrustedClickDownload(() => elementViewportPoint(downloadButton), "ChatGPT full-size image download");
    await debugLog("requestTrustedClickDownload", { ok: true, size: blob.size, type: blob.type });
    return blob;
  } catch (error) {
    await debugLog("downloadGptFullSizeImage failed", { error: String(error) });
    throw error;
  } finally {
    dialog.querySelector<HTMLElement>("[data-testid='close-button']")?.click();
  }
}

async function waitUntilTruthy<T>(check: () => T | null, timeoutMs: number): Promise<T | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = check();
    if (value) return value;
    await sleep(150);
  }
  return check();
}

function findGeminiDownloadButton(image: HTMLImageElement): HTMLElement | null {
  const container = image.closest<HTMLElement>(
    ".group\\/imagegen-image, [id^='image-'], generated-image, single-image, [data-testid='image-media-container']"
  ) ?? image.parentElement;
  if (!container) return null;
  const candidates = [...container.querySelectorAll<HTMLElement>("button,[role='button'],a")];
  return candidates.find(element => {
    const label = `${element.getAttribute("aria-label") ?? ""} ${element.title ?? ""} ${element.innerText ?? ""}`;
    // Gemini renders this button with an "on-hover-button" class that's
    // opacity:0 until the user's mouse is actually resting on the image, so
    // the usual isVisible() (which requires opacity !== "0") would reject
    // it in a headless/no-hover automation run even though it's a real,
    // clickable element occupying layout space. Only require that it isn't
    // display:none/visibility:hidden and has real dimensions.
    return isPresentInLayout(element) && /download full|download full-sized image|下载原图|下载完整/i.test(label);
  }) ?? null;
}

function findGeminiImageOverflowButton(image: HTMLImageElement): HTMLElement | null {
  const container = image.closest<HTMLElement>(
    "[data-testid='image-media-container'], .group\\/imagegen-image, [id^='image-'], generated-image, single-image"
  ) ?? image.parentElement;
  if (!container) return null;
  return container.querySelector<HTMLElement>("button[data-testid='image-overflow-menu-button']") ??
    [...container.querySelectorAll<HTMLElement>("button,[role='button']")]
      .find(el => isPresentInLayout(el) && /more options|更多选项/i.test(elementAccessibleLabel(el))) ??
    null;
}

function findGeminiDownloadMenuItem(): HTMLElement | null {
  const items = findGeminiOverlayItems();
  return items.find(el => /download full|download|下载原图|下载/i.test(elementAccessibleLabel(el))) ?? null;
}

// 只在预览浮层内部找按钮。整页找是上一版的老 bug：预览没打开时页面上还有
// 顶栏那个下载入口（实测坐标 x≈2048、y≈14），它同样带着下载图标，于是被
// 当成图片下载按钮点下去——什么都不会发生，最后 30 秒超时报
// "Timed out waiting for the download to start."。
function findDoubaoPreviewSaveButton(): HTMLElement | null {
  const overlay = doubaoPreviewOverlayRoot();
  if (!overlay) return null;
  const candidates = [...overlay.querySelectorAll<HTMLElement>("button,[role='button'],a")];
  return pickDoubaoPreviewSaveButton(candidates, {
    isVisible: isPresentInLayout,
    backgroundColor: element => getComputedStyle(element).backgroundColor
  });
}

// 预览是盖住整屏的浮层：标注工具只在预览打开时才渲染，所以从它往上找
// 「覆盖大半屏的祖先」或「position: fixed 的祖先」当浮层根。
// 找不到就返回 null —— 宁可不点，也不要在整页里乱认按钮。
function doubaoPreviewOverlayRoot(): HTMLElement | null {
  const marker = [...document.querySelectorAll<HTMLElement>(DOUBAO_PREVIEW_MARKER_SELECTOR)].find(isPresentInLayout);
  if (!marker) return null;
  let fixedAncestor: HTMLElement | null = null;
  let node: HTMLElement | null = marker;
  for (let depth = 0; node && depth < 16; depth += 1) {
    const rect = node.getBoundingClientRect();
    if (rect.width >= innerWidth * 0.8 && rect.height >= innerHeight * 0.8) return node;
    if (!fixedAncestor && getComputedStyle(node).position === "fixed") fixedAncestor = node;
    node = node.parentElement;
  }
  return fixedAncestor ?? marker.closest<HTMLElement>("[role='dialog']");
}

function isDoubaoImagePreviewOpen(): boolean {
  return [...document.querySelectorAll<HTMLElement>(DOUBAO_PREVIEW_MARKER_SELECTOR)].some(isPresentInLayout);
}

function closeDoubaoImagePreview(): void {
  const closeButton = [...document.querySelectorAll<HTMLElement>("button,[role='button']")]
    .find(element => isPresentInLayout(element) && /close|\u5173\u95ed/i.test(elementAccessibleLabel(element)));
  if (closeButton) {
    closeButton.click();
    return;
  }
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true }));
}

function isPresentInLayout(element: HTMLElement): boolean {
  const rect = element.getBoundingClientRect();
  const style = getComputedStyle(element);
  return rect.width > 0 && rect.height > 0 && style.display !== "none" && style.visibility !== "hidden";
}

function base64ToBlob(base64: string, contentType: string): Blob {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: contentType });
}

function findGptShareButton(image: HTMLImageElement): HTMLElement | null {
  const container = image.closest<HTMLElement>(".group\\/imagegen-image, [id^='image-']") ?? image.parentElement;
  if (!container) return null;
  const candidates = [...container.querySelectorAll<HTMLElement>("button,[role='button']")];
  // Like Gemini's download button, GPT's image overlay action bar
  // (data-testid="image-gen-overlay-*-actions") is opacity:0 by default and
  // only reaches opacity-100 on real hover/focus — isVisible() (which
  // requires opacity !== "0") would reject it in a no-hover automation run
  // even though it's present and clickable. Only require real layout
  // presence, not full CSS visibility.
  return candidates.find(element => isPresentInLayout(element) && /share this image/i.test(elementAccessibleLabel(element))) ?? null;
}

function findGptShareSheetDownloadButton(dialog: HTMLElement): HTMLElement | null {
  const candidates = [...dialog.querySelectorAll<HTMLElement>("button,[role='button']")];
  return candidates.find(element => isPresentInLayout(element) && /^download$/i.test((element.innerText ?? "").trim())) ?? null;
}

function elementAccessibleLabel(element: HTMLElement): string {
  return `${element.getAttribute("aria-label") ?? ""} ${element.title ?? ""} ${element.innerText ?? ""}`.trim();
}

function imageCandidates(image: HTMLImageElement): string[] {
  const values: string[] = [];
  const container = image.closest<HTMLElement>(
    ".group\\/imagegen-image, [id^='image-'], generated-image, single-image, [data-testid='image-media-container']"
  ) ?? image.parentElement;
  for (const element of [image, container].filter((el): el is HTMLElement => Boolean(el))) {
    for (const attribute of ["data-full-size-url", "data-download-url", "data-original-src", "data-src"]) {
      const value = element.getAttribute(attribute);
      if (value) values.push(value);
    }
  }
  for (const anchor of container?.querySelectorAll<HTMLAnchorElement>("a[href]") ?? []) {
    const label = `${anchor.innerText} ${anchor.getAttribute("aria-label") ?? ""} ${anchor.title ?? ""}`;
    if (/download|full size|原图|下载/i.test(label) || /\.(png|jpe?g|webp)(?:\?|$)/i.test(anchor.href)) {
      values.push(anchor.href);
    }
  }
  return [...new Set(values.map(value => {
    try {
      return new URL(value, location.href).href;
    } catch {
      return value;
    }
  }))].filter(value => /^(https?:|blob:|data:image\/)/i.test(value));
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

async function report(jobId: string, status: JobProgressMessage["status"], errorMessage?: string): Promise<void> {
  await sendProgress({ type: "JOB_PROGRESS", jobId, status, errorMessage });
}

async function sendProgress(message: JobProgressMessage): Promise<void> {
  await chrome.runtime.sendMessage(message);
}

async function traceJob(jobId: string, stage: string, data: Record<string, unknown> = {}): Promise<void> {
  const message: JobTraceMessage = { type: "JOB_TRACE", jobId, stage, data };
  try {
    await chrome.runtime.sendMessage(message);
  } catch {
    // Diagnostics must not disrupt image generation when the MV3 worker restarts.
  }
}

async function debugLog(label: string, data: unknown): Promise<void> {
  try {
    await fetch("http://127.0.0.1:17321/debug-log", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ label, data, href: location.href })
    });
  } catch {
    // best-effort diagnostic only
  }
}

async function setExpectingNavigation(expecting: boolean): Promise<void> {
  try {
    await chrome.runtime.sendMessage({ type: "EXPECT_NAVIGATION", expecting });
  } catch {
    // background may be temporarily unreachable during a service worker restart; the
    // navigation still proceeds, it just risks being misclassified as unexpected once.
  }
}

async function activateWorkerTab(jobId: string): Promise<void> {
  try {
    await chrome.runtime.sendMessage({ type: "ACTIVATE_TAB", jobId });
  } catch {
    // best-effort: activating the tab helps wake lazy-loaded image cards.
  }
}

function scrollDoubaoConversationToBottom(): void {
  const turns = [...document.querySelectorAll<HTMLElement>("[data-message-id]")];
  const lastTurn = turns.at(-1);
  if (lastTurn) {
    lastTurn.scrollIntoView({ block: "end", behavior: "instant" as ScrollBehavior });
    let parent: HTMLElement | null = lastTurn.parentElement;
    for (let depth = 0; parent && depth < 12; depth += 1) {
      if (parent.scrollHeight > parent.clientHeight + 20) {
        parent.scrollTop = parent.scrollHeight;
      }
      parent = parent.parentElement;
    }
  }
  window.scrollTo(0, document.documentElement.scrollHeight);
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}
