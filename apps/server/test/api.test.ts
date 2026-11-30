import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildServer, isReadableLocalDownload } from "../src/api.js";
import { JobStore } from "../src/store.js";
import { PNG } from "pngjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

let tmp = "";

function solidPng(width: number, height: number, rgb: [number, number, number]): Buffer {
  const png = new PNG({ width, height });
  for (let i = 0; i < width * height; i++) {
    png.data[i * 4] = rgb[0];
    png.data[i * 4 + 1] = rgb[1];
    png.data[i * 4 + 2] = rgb[2];
    png.data[i * 4 + 3] = 255;
  }
  return PNG.sync.write(png);
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "auto-chat-api-"));
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("job assets API", () => {
  it("serves the jobs dashboard with job and global configuration sections", async () => {
    const store = new JobStore(tmp);
    await store.init();
    const app = await buildServer(store);

    const response = await app.inject("/");

    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toContain("text/html");
    expect(response.body).toContain("当前系统全局配置");
    expect(response.body).toContain("任务指标与配置释义");
    expect(response.body).toContain("autoChatReloadOnly");
    expect(response.body).toContain("标签页");
    expect(response.body).toContain("jobRenderSignatures");
    expect(response.body).toContain("data-job-id");
    expect(response.body).toContain('role="tablist"');
    expect(response.body).toContain('data-tab-panel="config"');
    expect(response.body).toContain('id="legend-dialog"');
    expect(response.body).toContain("指标释义");
    expect(response.body).toContain("data-retry");
    expect(response.body).toContain("data-recheck");
    expect(response.body).toContain("重新检测");
    expect(response.body).toContain("data-reset-dispatch");
    expect(response.body).toContain("解除阻塞");
    expect(response.body).toContain("data-copy-id");
    expect(response.body).toContain("已复制任务 ID");
    expect(response.body).toContain('id="filter-id"');
    expect(response.body).toContain('id="filter-status"');
    expect(response.body).toContain('id="filter-platform"');
    expect(response.body).toContain('id="filter-mode"');
    expect(response.body).toContain('id="pagination"');
    expect(response.body).toContain('id="page-size"');
    expect(response.body).toContain('id="page-prev"');
    expect(response.body).toContain('id="page-next"');
    expect(response.body).toContain("data-status-update");
    expect(response.body).toContain("updateJobStatus");
    expect(response.body).toContain("renderPagination");
    expect(response.body).toContain("isStatusSelectActive");
    expect(response.body).toContain("target.insertBefore(row, nextRow)");
    expect(response.body).toContain(".row-actions { display: flex; flex-wrap: wrap;");
    expect(response.body).toContain('id="config-form"');
    expect(response.body).toContain('id="config-fields"');
    expect(response.body).toContain('id="config-save"');
    expect(response.body).toContain('id="config-reset"');
    expect(response.body).toContain("saveGlobalConfig");
    expect(response.body).toContain("collectConfigForm");
    expect(response.body).toContain("configFormDirty");
    expect(response.body).toContain("doubaoUrl");
    await app.close();
    store.close();
  });

  it("patches, clears and validates the global configuration", async () => {
    const store = new JobStore(tmp);
    await store.init();
    const app = await buildServer(store);

    const saved = await app.inject({
      method: "PATCH",
      url: "/config",
      payload: { maxConcurrency: 3, autoRetry: true, maxRetries: 4, webhookUrls: ["https://example.com/hook"] }
    });

    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toMatchObject({
      maxConcurrency: 3,
      autoRetry: true,
      maxRetries: 4,
      webhookUrls: ["https://example.com/hook"]
    });

    // The dashboard sends null for an emptied optional field; JSON has no undefined.
    const cleared = await app.inject({
      method: "PATCH",
      url: "/config",
      payload: { autoRetry: false, maxRetries: null }
    });

    expect(cleared.statusCode).toBe(200);
    expect(cleared.json()).not.toHaveProperty("maxRetries");
    expect(store.getConfig().maxRetries).toBeUndefined();

    const rejected = await app.inject({ method: "PATCH", url: "/config", payload: { maxConcurrency: 99 } });

    expect(rejected.statusCode).toBe(400);
    expect(rejected.json()).toMatchObject({
      error: "invalid_config",
      issues: [{ path: "maxConcurrency" }]
    });
    expect(store.getConfig().maxConcurrency).toBe(3);

    const missingRetries = await app.inject({ method: "PATCH", url: "/config", payload: { autoRetry: true } });

    expect(missingRetries.statusCode).toBe(400);
    expect(missingRetries.json()).toMatchObject({ error: "invalid_config", issues: [{ path: "maxRetries" }] });
    await app.close();
    store.close();
  });

  it("updates a job status through the status API", async () => {
    const store = new JobStore(tmp);
    await store.init();
    store.createJob({ id: "job_status", platform: "gpt", prompt: "hello", sourceImages: [], metadata: {} });
    const app = await buildServer(store);

    const response = await app.inject({
      method: "POST",
      url: "/jobs/job_status/status",
      payload: { status: "needs_manual" }
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ id: "job_status", status: "needs_manual" });
    expect(fs.readFileSync(path.join(tmp, "data/jobs/job_status/events.jsonl"), "utf8"))
      .toContain('"status":"needs_manual"');
    await app.close();
    store.close();
  });

  it("requeues and dispatches a failed job for manual retriggering", async () => {
    const store = new JobStore(tmp);
    await store.init();
    store.createJob({ id: "job_retry", platform: "gpt", prompt: "hello", sourceImages: [], metadata: {} });
    store.markManual("job_retry", "manual intervention required");
    const app = await buildServer(store);

    const retryResponse = await app.inject({ method: "POST", url: "/jobs/job_retry/retry" });

    expect(retryResponse.statusCode).toBe(200);
    expect(retryResponse.json()).toMatchObject({ id: "job_retry", status: "queued", attempt: 1 });

    const dispatchResponse = await app.inject({
      method: "POST",
      url: "/dispatch",
      payload: { platform: "gpt", jobId: "job_retry" }
    });

    expect(dispatchResponse.statusCode).toBe(200);
    expect(dispatchResponse.json()).toMatchObject({ platform: "gpt", jobId: "job_retry" });
    await app.close();
    store.close();
  });

  it("resets only queued jobs with a fresh targeted dispatch signal", async () => {
    const store = new JobStore(tmp);
    await store.init();
    store.createJob({ id: "job_dispatch_reset", platform: "gemini", prompt: "hello", sourceImages: [], metadata: {} });
    store.updateStatus("job_dispatch_reset", {
      status: "queued",
      tabId: 123,
      workerId: "stale_worker",
      errorMessage: "stale claim"
    });
    const app = await buildServer(store);

    const response = await app.inject({ method: "POST", url: "/jobs/job_dispatch_reset/dispatch/reset" });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      job: { id: "job_dispatch_reset", status: "queued", tabId: null, workerId: null, errorMessage: null },
      dispatch: { platform: "gemini", jobId: "job_dispatch_reset", token: expect.any(String) }
    });
    expect(fs.readFileSync(path.join(tmp, "data/jobs/job_dispatch_reset/events.jsonl"), "utf8"))
      .toContain("job_dispatch_reset");

    store.updateStatus("job_dispatch_reset", { status: "waiting_generation" });
    const rejected = await app.inject({ method: "POST", url: "/jobs/job_dispatch_reset/dispatch/reset" });
    expect(rejected.statusCode).toBe(409);
    expect(rejected.json()).toMatchObject({ error: "job_not_queued", status: "waiting_generation" });
    await app.close();
    store.close();
  });

  it("rejects a task whose parent job does not exist", async () => {
    const store = new JobStore(tmp);
    await store.init();
    const app = await buildServer(store);

    const response = await app.inject({
      method: "POST",
      url: "/jobs",
      payload: {
        id: "orphan",
        parentJobId: "missing_parent",
        prompt: "child",
        sourceImages: [],
        metadata: {}
      }
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({
      error: "parent_job_not_found",
      parentJobId: "missing_parent",
      message: "父任务不存在: missing_parent"
    });
    expect(store.getJob("orphan")).toBeNull();
    await app.close();
    store.close();
  });

  it("requests a targeted dispatch when rechecking a running job", async () => {
    const store = new JobStore(tmp);
    await store.init();
    store.createJob({ id: "job_recheck", platform: "gpt", prompt: "hello", sourceImages: [], metadata: {} });
    store.updateStatus("job_recheck", {
      status: "waiting_generation",
      tabId: 123,
      conversationUrl: "https://chatgpt.com/c/recheck",
      workerId: "worker"
    });
    const app = await buildServer(store);

    const response = await app.inject({ method: "POST", url: "/jobs/job_recheck/recheck" });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      job: { id: "job_recheck", status: "waiting_generation" },
      dispatch: { platform: "gpt", jobId: "job_recheck" }
    });
    expect(fs.readFileSync(path.join(tmp, "data/jobs/job_recheck/events.jsonl"), "utf8"))
      .toContain("job_recheck_requested");
    await app.close();
    store.close();
  });

  it("rejects rechecking jobs that are not running or have no conversation URL", async () => {
    const store = new JobStore(tmp);
    await store.init();
    store.createJob({ id: "queued_recheck", platform: "gpt", prompt: "queued", sourceImages: [], metadata: {} });
    store.createJob({ id: "missing_url_recheck", platform: "gpt", prompt: "running", sourceImages: [], metadata: {} });
    store.updateStatus("missing_url_recheck", { status: "waiting_generation", workerId: "worker" });
    const app = await buildServer(store);

    const queuedResponse = await app.inject({ method: "POST", url: "/jobs/queued_recheck/recheck" });
    const missingUrlResponse = await app.inject({ method: "POST", url: "/jobs/missing_url_recheck/recheck" });

    expect(queuedResponse.statusCode).toBe(409);
    expect(queuedResponse.json()).toMatchObject({ error: "job_not_running", status: "queued" });
    expect(missingUrlResponse.statusCode).toBe(400);
    expect(missingUrlResponse.json()).toMatchObject({ error: "conversation_url_missing" });
    await app.close();
    store.close();
  });

  it("serves text assets as UTF-8", async () => {
    const store = new JobStore(tmp);
    await store.init();
    store.createJob({ id: "job_text", mode: "text", prompt: "hello", sourceImages: [], metadata: {} });
    store.saveArtifact("job_text", {
      kind: "text_output",
      filename: "output-01.txt",
      contentType: "text/plain; charset=utf-8",
      dataBase64: Buffer.from("文本结果").toString("base64")
    });
    const app = await buildServer(store);

    const response = await app.inject("/job-assets/job_text/outputs/output-01.txt");

    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toBe("text/plain; charset=utf-8");
    expect(response.body).toBe("文本结果");
    await app.close();
    store.close();
  });

  it("returns 400 when reloading a job without a recorded conversation URL", async () => {
    const store = new JobStore(tmp);
    await store.init();
    store.createJob({ id: "job_without_url", prompt: "hello", sourceImages: [], metadata: {} });
    const app = await buildServer(store);

    const response = await app.inject({ method: "POST", url: "/jobs/job_without_url/reload" });

    expect(response.statusCode).toBe(400);
    await app.close();
    store.close();
  });
});

describe("local downloads read endpoint", () => {
  const downloadsDir = path.join(os.homedir(), "Downloads");
  const testDownloadPaths: string[] = [];

  afterEach(() => {
    for (const filePath of testDownloadPaths.splice(0)) {
      fs.rmSync(filePath, { force: true });
    }
  });

  it("reads back a downloaded image from the user's Downloads folder and deletes it", async () => {
    fs.mkdirSync(downloadsDir, { recursive: true });
    const filePath = path.join(downloadsDir, `auto-chat-test-${Date.now()}.png`);
    testDownloadPaths.push(filePath);
    fs.writeFileSync(filePath, Buffer.from("fake-png-bytes"));
    const store = new JobStore(tmp);
    await store.init();
    const app = await buildServer(store);

    const response = await app.inject({ method: "POST", url: "/local-downloads/read", payload: { path: filePath } });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ contentType: "image/png" });
    expect(Buffer.from(response.json().base64, "base64").toString()).toBe("fake-png-bytes");
    expect(fs.existsSync(filePath)).toBe(false);
    await app.close();
    store.close();
  });

  it("rejects a path outside the Downloads folder", async () => {
    const store = new JobStore(tmp);
    await store.init();
    const app = await buildServer(store);
    const outsidePath = path.join(tmp, "not-a-download.png");
    fs.writeFileSync(outsidePath, Buffer.from("x"));

    const response = await app.inject({ method: "POST", url: "/local-downloads/read", payload: { path: outsidePath } });

    expect(response.statusCode).toBe(400);
    expect(fs.existsSync(outsidePath)).toBe(true);
    await app.close();
    store.close();
  });

  it("rejects a non-image extension even inside the Downloads folder", async () => {
    const store = new JobStore(tmp);
    await store.init();
    const app = await buildServer(store);
    fs.mkdirSync(downloadsDir, { recursive: true });
    const scriptPath = path.join(downloadsDir, `auto-chat-test-${Date.now()}.sh`);

    const response = await app.inject({ method: "POST", url: "/local-downloads/read", payload: { path: scriptPath } });

    expect(response.statusCode).toBe(400);
    await app.close();
    store.close();
  });
});

// artifact 上传是去水印的主入口，服务端是唯一的实现点（插件不再自己算）。
// 这里守的是那几道闸：算法碰不该碰的图，比它漏掉一个水印贵得多。
describe("artifact upload watermark handling", () => {
  async function uploadOutput(store: JobStore, jobId: string, bytes: Buffer) {
    const app = await buildServer(store, undefined, false);
    const response = await app.inject({
      method: "POST",
      url: `/jobs/${jobId}/artifacts`,
      payload: {
        kind: "output",
        filename: "output-01.png",
        contentType: "image/png",
        dataBase64: bytes.toString("base64")
      }
    });
    await app.close();
    return response;
  }

  function savedBytes(jobId: string): Buffer {
    return fs.readFileSync(path.join(tmp, "data", "jobs", jobId, "outputs", "output-01.png"));
  }

  it("leaves a watermark-free Gemini output byte-identical", async () => {
    const store = new JobStore(tmp);
    await store.init();
    store.createJob({ id: "wm_gemini", platform: "gemini", prompt: "hi", sourceImages: [], metadata: {} });
    const bytes = solidPng(64, 64, [30, 40, 50]);

    expect((await uploadOutput(store, "wm_gemini", bytes)).statusCode).toBe(200);

    expect(savedBytes("wm_gemini").equals(bytes)).toBe(true);
    store.close();
  });

  it("never touches a non-Gemini output", async () => {
    const store = new JobStore(tmp);
    await store.init();
    store.createJob({ id: "wm_gpt", platform: "gpt", prompt: "hi", sourceImages: [], metadata: {} });
    const bytes = solidPng(64, 64, [30, 40, 50]);

    await uploadOutput(store, "wm_gpt", bytes);

    expect(savedBytes("wm_gpt").equals(bytes)).toBe(true);
    store.close();
  });
});

// 手动点 Gemini 页面下载按钮那条路：文件已经在 Downloads 里了，这个端点就地覆盖。
// 「带水印的真图会被换掉」靠 watermark.test.ts 覆盖算法本身，这里只验证端点的闸门
// 和「不该动的时候一个字节都不写」——写坏用户 Downloads 里的原图是最贵的错。
describe("manual download dewatermark API", () => {
  const downloadsDir = path.join(os.homedir(), "Downloads");
  const testDownloadPaths: string[] = [];

  afterEach(() => {
    for (const filePath of testDownloadPaths.splice(0)) {
      fs.rmSync(filePath, { force: true });
    }
  });

  async function dewatermark(store: JobStore, target: string) {
    const app = await buildServer(store, undefined, false);
    const response = await app.inject({
      method: "POST",
      url: "/local-downloads/dewatermark",
      payload: { path: target }
    });
    await app.close();
    return response;
  }

  function writeDownload(extension: string, bytes: Buffer): string {
    fs.mkdirSync(downloadsDir, { recursive: true });
    const filePath = path.join(downloadsDir, `auto-chat-test-${Date.now()}-${Math.random().toString(36).slice(2)}.${extension}`);
    testDownloadPaths.push(filePath);
    fs.writeFileSync(filePath, bytes);
    return filePath;
  }

  it("leaves a watermark-free image byte-identical", async () => {
    const store = new JobStore(tmp);
    await store.init();
    const target = writeDownload("png", solidPng(64, 64, [10, 20, 30]));
    const before = fs.readFileSync(target);

    const response = await dewatermark(store, target);

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ changed: false, reason: "no_watermark" });
    expect(fs.readFileSync(target).equals(before)).toBe(true);
    store.close();
  });

  it("does nothing when removeGeminiWatermark is off", async () => {
    const store = new JobStore(tmp);
    await store.init();
    store.updateConfig({ removeGeminiWatermark: false });
    const target = writeDownload("png", solidPng(64, 64, [10, 20, 30]));
    const before = fs.readFileSync(target);

    const response = await dewatermark(store, target);

    expect(response.json()).toMatchObject({ changed: false, reason: "disabled" });
    expect(fs.readFileSync(target).equals(before)).toBe(true);
    store.close();
  });

  // 视频扩展名过得了 Downloads 那道闸（读回豆包视频要用），但去水印只做图片。
  it("skips a video that passes the Downloads path check", async () => {
    const store = new JobStore(tmp);
    await store.init();
    const target = writeDownload("mp4", Buffer.from("not really a video"));

    const response = await dewatermark(store, target);

    expect(response.json()).toMatchObject({ changed: false, reason: "unsupported_type" });
    expect(fs.existsSync(target)).toBe(true);
    store.close();
  });

  it("rejects a path outside the Downloads folder", async () => {
    const store = new JobStore(tmp);
    await store.init();
    const outsidePath = path.join(tmp, "not-a-download.png");
    fs.writeFileSync(outsidePath, solidPng(8, 8, [1, 2, 3]));
    const before = fs.readFileSync(outsidePath);

    const response = await dewatermark(store, outsidePath);

    expect(response.statusCode).toBe(400);
    expect(fs.readFileSync(outsidePath).equals(before)).toBe(true);
    store.close();
  });
});

describe("isReadableLocalDownload", () => {
  it("accepts an image path inside the Downloads folder", () => {
    const target = path.join(os.homedir(), "Downloads", "photo.png");
    expect(isReadableLocalDownload(target)).toBe(true);
  });

  it("rejects path traversal out of the Downloads folder", () => {
    const target = path.join(os.homedir(), "Downloads", "..", "..", "etc", "passwd");
    expect(isReadableLocalDownload(target)).toBe(false);
  });

  it("rejects a non-image extension", () => {
    const target = path.join(os.homedir(), "Downloads", "script.sh");
    expect(isReadableLocalDownload(target)).toBe(false);
  });

  // 豆包视频也是「页面下载 + 读回 Downloads」这条路。
  it("accepts a video path inside the Downloads folder", () => {
    expect(isReadableLocalDownload(path.join(os.homedir(), "Downloads", "clip.mp4"))).toBe(true);
    expect(isReadableLocalDownload(path.join(os.homedir(), "Downloads", "clip.webm"))).toBe(true);
    expect(isReadableLocalDownload(path.join(os.homedir(), "Downloads", "clip.mov"))).toBe(true);
  });

  it("rejects an empty path", () => {
    expect(isReadableLocalDownload("")).toBe(false);
  });
});

// 豆包 Seedream 5.5 出的是 HEIC：插件可能把原始字节直接传上来，
// 落盘前必须换成 png/jpeg，否则 outputs/ 里会躺一个下游打不开的文件。
describe("doubao HEIC output conversion", () => {
  const darwinOnly = process.platform === "darwin" ? it : it.skip;

  // sips 生成一张真 HEIC 当样本，避免用假的 ftyp 头骗过检测。
  function heicFixture(): Buffer | null {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "auto-chat-heic-fixture-"));
    const png = path.join(dir, "in.png");
    const heic = path.join(dir, "out.heic");
    fs.writeFileSync(png, solidPng(48, 48, [10, 120, 200]));
    const result = spawnSync("/usr/bin/sips", ["-s", "format", "heic", png, "--out", heic]);
    const bytes = result.status === 0 && fs.existsSync(heic) ? fs.readFileSync(heic) : null;
    fs.rmSync(dir, { recursive: true, force: true });
    return bytes;
  }

  async function uploadHeic(store: JobStore, jobId: string, bytes: Buffer, filename: string) {
    const app = await buildServer(store, undefined, false);
    const response = await app.inject({
      method: "POST",
      url: `/jobs/${jobId}/artifacts`,
      payload: { kind: "output", filename, contentType: "image/heic", dataBase64: bytes.toString("base64") }
    });
    await app.close();
    return response;
  }

  darwinOnly("converts HEIC to PNG by default and renames the file", async () => {
    const store = new JobStore(tmp);
    await store.init();
    store.createJob({ id: "heic_png", platform: "doubao", prompt: "hi", sourceImages: [], metadata: {} });
    const heic = heicFixture();
    expect(heic).not.toBeNull();

    const response = await uploadHeic(store, "heic_png", heic!, "output-01.heic");
    expect(response.statusCode).toBe(200);

    const outputs = path.join(tmp, "data", "jobs", "heic_png", "outputs");
    expect(fs.readdirSync(outputs)).toEqual(["output-01.png"]);
    const saved = fs.readFileSync(path.join(outputs, "output-01.png"));
    expect(saved.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    store.close();
  });

  darwinOnly("honours doubaoOutputFormat=jpeg", async () => {
    const store = new JobStore(tmp);
    await store.init();
    store.updateConfig({ doubaoOutputFormat: "jpeg" });
    store.createJob({ id: "heic_jpg", platform: "doubao", prompt: "hi", sourceImages: [], metadata: {} });
    const heic = heicFixture();
    expect(heic).not.toBeNull();

    const response = await uploadHeic(store, "heic_jpg", heic!, "output-01.heic");
    expect(response.statusCode).toBe(200);

    const outputs = path.join(tmp, "data", "jobs", "heic_jpg", "outputs");
    expect(fs.readdirSync(outputs)).toEqual(["output-01.jpg"]);
    const saved = fs.readFileSync(path.join(outputs, "output-01.jpg"));
    expect(saved.subarray(0, 3)).toEqual(Buffer.from([0xff, 0xd8, 0xff]));
    store.close();
  });

  it("leaves a genuine PNG untouched", async () => {
    const store = new JobStore(tmp);
    await store.init();
    store.createJob({ id: "plain_png", platform: "doubao", prompt: "hi", sourceImages: [], metadata: {} });
    const bytes = solidPng(32, 32, [1, 2, 3]);

    const response = await uploadHeic(store, "plain_png", bytes, "output-01.png");
    expect(response.statusCode).toBe(200);

    const saved = fs.readFileSync(path.join(tmp, "data", "jobs", "plain_png", "outputs", "output-01.png"));
    expect(saved.equals(bytes)).toBe(true);
    store.close();
  });
});
