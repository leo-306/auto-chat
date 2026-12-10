import type { AppConfig, DispatchState, Job, JobPlatform, JobStatus } from "auto-chat-shared";
import type { EmptyAssistantRecoveryMode } from "./recovery.js";

export type WorkerRecord = {
  tabId: number;
  jobId: string;
  platform: JobPlatform;
  startedAt: number;
  lastStateAt: number;
  refreshCount: number;
  rateLimitRefreshCount: number;
  expectingReload: boolean;
};

export type StartJobMessage = {
  type: "START_JOB";
  job: Job;
  config: AppConfig;
  recoveryMode?: EmptyAssistantRecoveryMode;
};

export type JobProgressMessage = {
  type: "JOB_PROGRESS";
  jobId: string;
  status: JobStatus | "maybe_done" | "rate_limited";
  signature?: string;
  errorMessage?: string;
  images?: Array<{
    index: number;
    sourceId: string;
    dataUrl: string;
    contentType: string;
    byteLength?: number;
    sha256?: string;
    acquisition?: "gpt_direct" | "gpt_share_sheet" | "gemini_download" | "doubao_download" | "element_url";
  }>;
  videos?: Array<{
    index: number;
    sourceId: string;
    dataUrl: string;
    contentType: string;
    byteLength?: number;
    sha256?: string;
    acquisition?: "doubao_video_download" | "gemini_video_download";
  }>;
  imageOrderComplete?: boolean;
  text?: string;
  recoveryMode?: EmptyAssistantRecoveryMode;
};

export type JobTraceMessage = {
  type: "JOB_TRACE";
  jobId: string;
  stage: string;
  data?: Record<string, unknown>;
};

export type PlatformState = {
  paused: boolean;
  workers: WorkerRecord[];
  lastDebug?: string;
};

export type PopupState = {
  serverOk: boolean;
  activePlatform: JobPlatform;
  extensionVersion: string;
  lastAcknowledgedDispatchId: number | null;
  lastAcknowledgedDispatchToken: string | null;
  pendingDispatch: DispatchState | null;
  platforms: Record<JobPlatform, PlatformState>;
};

export type DebugInspectMessage = {
  type: "DEBUG_INSPECT";
  jobId?: string;
};

export type ExpectNavigationMessage = {
  type: "EXPECT_NAVIGATION";
  expecting: boolean;
};

export type ActivateTabMessage = {
  type: "ACTIVATE_TAB";
  jobId: string;
};

export type GptExistingConversationRedirectCheckMessage = {
  type: "CHECK_GPT_EXISTING_CONVERSATION_REDIRECT";
};

// Asked of a tab that is about to be reused for a follow-up job. A reused tab
// keeps whatever content script it was loaded with, and that script is orphaned
// by an extension reload (or update) — it can no longer answer any message, so
// START_JOB would time out and the job would die with "Could not contact
// content script". An unanswered ping is the signal to reload the tab and get a
// live script injected instead.
export type ContentScriptPingMessage = {
  type: "PING_CONTENT_SCRIPT";
};

export type GptExistingConversationRedirectCheckResult = {
  hasUnavailableContent: boolean;
};

// Both Gemini's "Download full-sized image" button and GPT's Share-sheet
// "Download" button are the only reliable way to reach a platform's
// original generated image asset — clicking them for real and letting
// background.ts capture the resulting browser download. A synthetic click
// from the content script doesn't carry the "transient user activation"
// these handlers need to reliably trigger a real download, so content.ts
// hands background.ts the target button's on-screen coordinates over an
// "image-download-capture" runtime.connect port, and background.ts
// dispatches a trusted click via chrome.debugger's Input.dispatchMouseEvent
// before capturing the resulting chrome.downloads event. Only one capture
// can be in flight at a time (Chrome's downloads API has no way to tell two
// concurrent downloads apart at onCreated time), so requests queue and each
// port gets its own "RESULT" message once its turn comes up and the
// download has been captured, read back, and cleaned up.
export type RequestImageDownloadResult =
  | { ok: true; contentType: string; base64: string }
  | { ok: false; error: string };

export type DebugInspectResult = {
  ok: boolean;
  jobId: string | null;
  pageJobId: string | null;
  url: string;
  hasJobAssistant: boolean;
  hasError: boolean;
  isInterrupted: boolean;
  isGenerating: boolean;
  loadedImages: number;
  scopedImages: number;
  pageImages: number;
  loadedVideos: number;
  expectedImages: number | null;
  signature: string;
  errorText?: string;
};
