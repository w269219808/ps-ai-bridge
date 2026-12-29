const { app, core, imaging, action } = require("photoshop");
const uxp = require("uxp");
const fs = uxp.storage.localFileSystem;
const $ = (id) => document.getElementById(id);

// 必须与 manifest.json 中 requiredPermissions.network.domains 完全一致；UXP 6 不匹配 127.0.0.1。
const BRIDGE_URL = "http://localhost:19888";
let inboxFolderCache = null;
let currentWidth = 0;
let currentHeight = 0;
let receiveToken = 0;
let sending = false;

function setStatus(msg, isErr = false) {
  const el = $("status");
  if (el) {
    el.style.color = isErr ? "#ff7b7b" : "#9ad19a";
    el.textContent = msg;
  }
}

function showErr(err) {
  const msg = (err && (err.message || String(err))) ? (err.message || String(err)) : String(err);
  setStatus("失败: " + msg, true);
  console.error(err);
}

window.addEventListener("unhandledrejection", (e) => {
  showErr(e.reason || e);
});

function updateFolderHint() {
  const el = $("folderPath");
  if (el) {
    el.textContent = inboxFolderCache
      ? "inbox: " + (inboxFolderCache.nativePath || inboxFolderCache.name || "(已选择)")
      : "尚未选择文件夹";
  }
}

async function pickInboxFolder() {
  try {
    const folder = await fs.getFolder();
    if (!folder) throw new Error("未选择 inbox 文件夹");
    inboxFolderCache = folder;
    updateFolderHint();
    setStatus("inbox 已选择");
    return folder;
  } catch (err) {
    showErr(err);
    return null;
  }
}

function getInboxFolder() {
  if (!inboxFolderCache) throw new Error("请先点击“选择 inbox 文件夹”");
  return inboxFolderCache;
}

/**
 * 读取选区，直接返回PNG二进制ArrayBuffer，不生成base64字符串
 * 没有选区则读取整张文档；不新建临时文档，画布无闪烁
 * @returns {Promise<{buffer:ArrayBuffer,width:number,height:number}>}
 */
async function readSelectionAsPngBuffer() {
  const doc = app.activeDocument;
  if (!doc) throw new Error("请先打开一张图片");

  return await core.executeAsModal(async () => {
    const docWidth = Math.round(doc.width);
    const docHeight = Math.round(doc.height);

    let bounds;
    const sel = doc.selection;
    if (sel && sel.bounds) {
      const b = sel.bounds;
      bounds = {
        left: Math.max(0, Math.round(b.left)),
        top: Math.max(0, Math.round(b.top)),
        right: Math.min(docWidth, Math.round(b.right)),
        bottom: Math.min(docHeight, Math.round(b.bottom))
      };
    } else {
      bounds = { left: 0, top: 0, right: docWidth, bottom: docHeight };
    }

    const width = bounds.right - bounds.left;
    const height = bounds.bottom - bounds.top;
    if (width <= 0 || height <= 0) throw new Error("选区为空");

    const pixelRes = await imaging.getPixels({
      documentID: doc.id,
      sourceBounds: bounds,
      colorSpace: "RGB",
      targetSize: { width, height },
      applyAlpha: true
    });

    const imageData = pixelRes.imageData;
    const components = imageData.components;
    const raw = await imageData.getData({ chunky: true });

    const tempData = await imaging.createImageDataFromBuffer(raw, {
      width,
      height,
      components,
      colorSpace: "RGB"
    });

    // base64:false → 返回PNG原始二进制数组，不再输出base64字符串
    const pngBuffer = await imaging.encodeImageData({
      imageData: tempData,
      base64: false
    });

    imageData.dispose();
    tempData.dispose();

    return { buffer: pngBuffer, width, height };
  }, { commandName: "Read Selection Pixels" });
}

/** UI预览用：二进制buffer转blob预览，仅面板显示，不写磁盘 */
function bufferToDataUrl(buf, mime = "image/png") {
  const bytes = new Uint8Array(buf);
  const blob = new Blob([bytes], { type: mime || "image/png" });
  return URL.createObjectURL(blob);
}

function revokePreviewUrl(img) {
  // UXP 的 <img> 在首次赋值前 src 可能是 null，不能直接调用 startsWith。
  const current = img && typeof img.src === "string" ? img.src : "";
  if (current.startsWith("blob:")) URL.revokeObjectURL(current);
}

function showPreview(buffer) {
  const img = $("previewImg");
  const hint = $("previewHint");
  if (!img || !hint) return;
  revokePreviewUrl(img);
  img.src = bufferToDataUrl(buffer);
  img.style.display = "block";
  hint.style.display = "none";
}

function showResultPreview(buffer, mime) {
  const img = $("resultImg");
  const hint = $("resultHint");
  if (!img || !hint) return;
  revokePreviewUrl(img);
  img.src = bufferToDataUrl(buffer, mime);
  img.style.display = "block";
  hint.style.display = "none";
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function request(method, url, responseType = "text", timeoutMs = 10000) {
  // UXP 没有浏览器里的 XMLHttpRequest，使用 UXP 提供的 Fetch API。
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error("请求中转服务超时")), timeoutMs);
  });
  const task = (async () => {
    const res = await fetch(url, { method, cache: "no-store" });
    const text = responseType === "text" ? await res.text() : "";
    const data = responseType === "arraybuffer" ? await res.arrayBuffer() : undefined;
    return {
      status: res.status,
      ok: Boolean(res.ok),
      text,
      data,
      contentType: (res.headers && res.headers.get("Content-Type")) || "",
    };
  })();
  try {
    return await Promise.race([task, timeout]);
  } catch (err) {
    throw new Error(`无法连接中转服务: ${(err && err.message) || err}`);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function getJobStatus(jobId) {
  const res = await request("GET", `${BRIDGE_URL}/job/${encodeURIComponent(jobId)}`, "text", 5000);
  let body = {};
  try { body = JSON.parse(res.text || "{}"); } catch (_) {}
  return { status: res.status, body };
}

function statusText(job) {
  if (job.status === "pending") return "中转已接收，等待浏览器扩展领取…";
  if (job.status === "filled") return "选区已填入浏览器，等待提交…";
  if (job.status === "waiting_result") return job.message || "浏览器正在等待豆包生成图片…";
  return job.message || `任务状态: ${job.status}`;
}

/** 把中转服务保存的成图以“置入嵌入对象”的方式放进当前文档的新图层 */
async function placeGeneratedImage(buffer, mime, jobId) {
  const extMap = {
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/webp": "webp",
    "image/gif": "gif",
    "image/avif": "avif",
  };
  const ext = extMap[mime] || "png";
  const tempFolder = await fs.getTemporaryFolder();
  const tempFile = await tempFolder.createFile(
    `ps_ai_result_${String(jobId).replace(/[^a-zA-Z0-9_-]/g, "")}.${ext}`,
    { overwrite: true }
  );
  await tempFile.write(buffer, { format: uxp.storage.formats.binary });

  if (!app.documents || app.documents.length === 0) {
    await app.open(tempFile);
    return;
  }

  const token = await fs.createSessionToken(tempFile);
  await core.executeAsModal(async () => {
    await action.batchPlay([{
      _obj: "placeEvent",
      null: { _path: token, _kind: "local" },
      freeTransformCenterState: { _enum: "quadCenterState", _value: "QCSAverage" },
      offset: {
        _obj: "offset",
        horizontal: { _unit: "pixelsUnit", _value: 0 },
        vertical: { _unit: "pixelsUnit", _value: 0 },
      },
      _isCommand: true,
    }], {});
  }, { commandName: "放入 AI 生成图" });
}

async function receiveResult(jobId, job) {
  setStatus("已取回成图信息，正在下载原图…");
  const res = await request("GET", `${BRIDGE_URL}/result/${encodeURIComponent(jobId)}`, "arraybuffer", 30000);
  if (res.status !== 200) throw new Error(`下载生成图失败 HTTP ${res.status}`);
  const buffer = res.data;
  if (!buffer || !buffer.byteLength) throw new Error("下载到的生成图为空");
  const mime = (res.contentType || (job.result && job.result.mime) || "image/png").split(";")[0];

  setStatus(`原图已下载 (${(buffer.byteLength / 1024).toFixed(0)} KB)，正在显示预览…`);
  showResultPreview(buffer, mime);
  setStatus("预览已显示，正在置入 Photoshop 新图层…");
  try {
    await placeGeneratedImage(buffer, mime, jobId);
    const dims = job.result && job.result.width
      ? `${job.result.width}×${job.result.height}`
      : `${(buffer.byteLength / 1024).toFixed(0)} KB`;
    setStatus(`已取回并放入 Photoshop 新图层 ✓ (${dims})`);
  } catch (placeErr) {
    console.warn("置入 Photoshop 失败", placeErr);
    setStatus(`图片已取回并显示在结果预览，但置入图层失败: ${placeErr.message || placeErr}`, true);
  }
}

async function waitForResult(jobId, token, timeoutMs = 10 * 60 * 1000) {
  const deadline = Date.now() + timeoutMs;
  let lastShown = "";
  let networkFailures = 0;

  while (token === receiveToken && Date.now() < deadline) {
    let result;
    try {
      result = await getJobStatus(jobId);
      networkFailures = 0;
    } catch (err) {
      if (token !== receiveToken) return;
      networkFailures += 1;
      const reason = (err && err.message) || String(err);
      if (networkFailures >= 3) {
        throw new Error(`中转服务连接失败（已重试 ${networkFailures} 次）: ${reason}`);
      }
      setStatus(`等待中转服务恢复… (${networkFailures}/3) ${reason}`, true);
      await delay(1500);
      continue;
    }

    if (result.status === 404) {
      if (lastShown !== "not-found") {
        lastShown = "not-found";
        setStatus("中转服务尚未发现任务，检查 bridge/server.js 是否已重启…");
      }
      await delay(1200);
      continue;
    }
    if (result.status !== 200 || !result.body.ok) {
      throw new Error(result.body.error || `查询任务失败 HTTP ${result.status}`);
    }

    const job = result.body.job;
    if (job.status === "error" || job.status === "timeout") {
      throw new Error(job.error || job.message || "浏览器扩展处理失败");
    }

    if (job.status === "result_ready") {
      await receiveResult(jobId, job);
      return;
    }

    const text = statusText(job);
    if (text !== lastShown) {
      lastShown = text;
      setStatus(text);
    }
    await delay(1000);
  }

  if (token === receiveToken) {
    setStatus("等待生成图超时（10 分钟），请查看豆包页面或扩展状态", true);
  }
}

async function onSend() {
  if (sending) return;
  sending = true;
  const sendBtn = $("sendBtn");
  const pullBtn = $("pullResultBtn");
  if (sendBtn) sendBtn.disabled = true;
  if (pullBtn) pullBtn.disabled = true;
  try {
    const inbox = getInboxFolder();
    setStatus("正在读取选区像素...");

    const { buffer, width, height } = await readSelectionAsPngBuffer();
    currentWidth = width;
    currentHeight = height;

    showPreview(buffer);
    setStatus("正在写入 inbox...");

    const stamp = Date.now();
    const jobId = `ps_${stamp}`;
    const token = ++receiveToken;
    const imgRealName = `ps_selection_${stamp}.png`;
    const jsonRealName = `job_${stamp}.json`;

    // UXP 的 FileEntry 没有 rename()，直接写最终文件。
    // 顺序很重要：先完整写完图片，最后才创建并写入 JSON 任务描述。
    const imgEntry = await inbox.createFile(imgRealName, { overwrite: true });
    await imgEntry.write(buffer, { format: uxp.storage.formats.binary });

    const jobJson = JSON.stringify({
      jobId,
      prompt: ($("prompt") && $("prompt").value || "").trim(),
      autoSubmit: Boolean($("autoSubmit") && $("autoSubmit").checked),
      images: [{ name: "ps_selection.png", file: imgRealName }],
    });
    // 中转服务会忽略不完整的 JSON 并自动重试，因此不需要重命名。
    const jobEntry = await inbox.createFile(jsonRealName, { overwrite: true });
    await jobEntry.write(jobJson, { format: uxp.storage.formats.utf8 });

    setStatus("已发送到中转服务，正在等待扩展领取…");
    await waitForResult(jobId, token);
  } catch (err) {
    showErr(err);
  } finally {
    sending = false;
    if (sendBtn) sendBtn.disabled = false;
    if (pullBtn) pullBtn.disabled = false;
  }
}

async function onPullLatest() {
  if (sending) return;
  sending = true;
  const sendBtn = $("sendBtn");
  const pullBtn = $("pullResultBtn");
  if (sendBtn) sendBtn.disabled = true;
  if (pullBtn) pullBtn.disabled = true;
  try {
    setStatus("正在查询最近一次生成任务…");
    const res = await request("GET", `${BRIDGE_URL}/latest`, "text", 5000);
    if (res.status !== 200) throw new Error(`查询最近任务失败 HTTP ${res.status}`);
    let body = {};
    try { body = JSON.parse(res.text || "{}"); } catch (_) {}
    const job = body.job;
    if (!job) throw new Error("中转服务里还没有任务，请先发送一次选区");

    const token = ++receiveToken;
    if (job.status === "result_ready") {
      await receiveResult(job.id, job);
      return;
    }
    if (job.status === "pending" || job.status === "filled" || job.status === "waiting_result") {
      setStatus(statusText(job));
      await waitForResult(job.id, token);
      return;
    }
    throw new Error(job.error || job.message || "最近一次任务没有可用结果");
  } catch (err) {
    showErr(err);
  } finally {
    sending = false;
    if (sendBtn) sendBtn.disabled = false;
    if (pullBtn) pullBtn.disabled = false;
  }
}

document.addEventListener("DOMContentLoaded", () => {
  const pickBtn = $("pickFolderBtn");
  const sendBtn = $("sendBtn");
  const pullBtn = $("pullResultBtn");
  const preset = $("presetSelect");
  const promptEl = $("prompt");
  if (pickBtn) pickBtn.addEventListener("click", pickInboxFolder);
  if (!sendBtn) {
    setStatus("找不到 #sendBtn", true);
    return;
  }
  sendBtn.addEventListener("click", onSend);
  if (pullBtn) pullBtn.addEventListener("click", onPullLatest);

  if (preset && promptEl) {
    preset.addEventListener("change", () => {
      const v = preset.value;
      if (v) {
        promptEl.value = v;
        promptEl.dispatchEvent(new Event("input", { bubbles: true }));
      }
    });
  }
});
