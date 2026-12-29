const BRIDGE_URL = "http://127.0.0.1:19888";
const RESULT_TIMEOUT_MS = 180000;
let lastHandledId = null;
let handling = false;
let es = null;
const ALLOWED_HOSTS = [
  "doubao.com",
  "chatgpt.com",
  "openai.com",
  "gemini.google.com",
  "create.qianwen.com",
  "127.0.0.1:7860",
];

async function getActiveTab() {
  const isInternal = (url) =>
    /^(chrome|edge|about|devtools|view-source|chrome-extension|moz-extension):/i.test(url || "");

  const [focused] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  const focusedUrl = focused?.url || focused?.pendingUrl || "";
  if (focused?.id && !isInternal(focusedUrl)) {
    return focused;
  }

  const allActive = await chrome.tabs.query({ active: true });
  const candidates = allActive
    .filter((t) => {
      const u = t.url || t.pendingUrl || "";
      return t.id && !isInternal(u);
    })
    .sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0));

  return candidates[0] || null;
}

async function ackJob(id, ok, error = null, message = null) {
  try {
    await fetch(`${BRIDGE_URL}/ack`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id, status: ok ? "filled" : "error", ok, error, message }),
    });
  } catch (_) {}
}

async function reportProgress(id, status, info = {}) {
  try {
    const r = await fetch(`${BRIDGE_URL}/progress`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id, status, ...info }),
    });
    return await r.json();
  } catch (_) {
    return null;
  }
}

function blobToDataURL(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

async function fetchImageAsBase64(img) {
  if (img.base64) return img.base64;
  const url = img.url || (img.file ? `${BRIDGE_URL}/image/${encodeURIComponent(img.file)}` : null);
  if (!url) throw new Error("no url/file for image");
  const r = await fetch(url, { cache: "no-store" });
  if (!r.ok) throw new Error(`image fetch ${r.status}`);
  const blob = await r.blob();
  return await blobToDataURL(blob);
}

// ===== 页面扫描与抓图 =====

async function collectPageImages(tabId) {
  const [{ result }] = await chrome.scripting.executeScript({
    target: { tabId },
    func: () => [...document.images].map((el, index) => {
      let src = "";
      try { src = el.currentSrc || el.src || ""; } catch (_) {}
      const rect = el.getBoundingClientRect();
      let style = {};
      try { style = getComputedStyle(el); } catch (_) {}
      return {
        index,
        src,
        complete: Boolean(el.complete),
        naturalWidth: el.naturalWidth || 0,
        naturalHeight: el.naturalHeight || 0,
        displayWidth: Math.round(rect.width || 0),
        displayHeight: Math.round(rect.height || 0),
        visible: style.display !== "none" && style.visibility !== "hidden" && style.opacity !== "0",
        alt: String(el.alt || "").slice(0, 80),
      };
    }).filter((item) => item.src),
  });
  return Array.isArray(result) ? result : [];
}

async function snapshotBeforeSend(tabId) {
  try {
    const images = await collectPageImages(tabId);
    return {
      urls: [...new Set(images.map((img) => img.src))],
      total: images.length,
      capturedAt: Date.now(),
    };
  } catch (e) {
    console.warn("[snapshot] 发送前快照失败:", e.message);
    return { urls: [], total: 0, capturedAt: Date.now() };
  }
}

function shortSource(src) {
  try {
    const u = new URL(src);
    const path = u.pathname.length > 120 ? u.pathname.slice(0, 120) + "…" : u.pathname;
    return `${u.protocol}//${u.host}${path}`;
  } catch (_) {
    return String(src || "").slice(0, 100);
  }
}

function scoreDoubaoImage(img) {
  const s = img.src;
  let score = 0;
  if (/rc_gen_image/i.test(s)) score += 1000;
  if (/gen[_-]?image|generated[_-]?image|ai[_-]?image/i.test(s)) score += 300;
  if (/flow[_-]?imagex|byteimg\.com|imagex/i.test(s)) score += 120;
  if (/^https?:/i.test(s)) score += 20;
  if (/^blob:/i.test(s)) score -= 200;
  if (/avatar|emoji|icon|logo|favicon/i.test(s + " " + img.alt)) score -= 500;
  return score + Math.min(80, Math.floor((img.naturalWidth * img.naturalHeight) / 200000));
}

function scoreOtherImage(host, img) {
  const s = img.src;
  let score = 0;
  if (host.includes("qianwen.com")) {
    if (/dashscope-result|aliyuncs\.com/i.test(s)) score += 600;
    else if (/^blob:/i.test(s)) score += 100;
  } else if (host.includes("gemini.google.com")) {
    if (/googleusercontent|image_generation_content/i.test(s)) score += 600;
    if (/^blob:/i.test(s)) score += 120;
  } else if (host.includes("chatgpt.com") || host.includes("openai.com")) {
    if (/estuary\/content|oaiusercontent/i.test(s)) score += 600;
    if (/^blob:/i.test(s)) score += 120;
  }
  if (/avatar|emoji|icon|logo|favicon/i.test(s + " " + img.alt)) score -= 500;
  return score + Math.min(80, Math.floor((img.naturalWidth * img.naturalHeight) / 200000));
}

function chooseGeneratedImage(host, images, baseline, elapsedMs, firstSeen) {
  const known = new Set(baseline?.urls || []);
  const fresh = images.filter((img) => !known.has(img.src));
  const ready = fresh.filter((img) =>
    img.complete && img.visible && img.naturalWidth >= 256 && img.naturalHeight >= 256
  );

  if (host.includes("doubao.com")) {
    const stronglyGenerated = ready.filter((img) =>
      /rc_gen_image/i.test(img.src) &&
      !/cthumb|thumb/i.test(img.src) &&
      img.naturalWidth >= 512 &&
      img.naturalHeight >= 512
    );
    // 豆包上传的选区预览与最终成图可能都来自图片 CDN。优先只认 rc_gen_image；
    // 若 CDN 路径以后改名，只考虑提交 6 秒后才首次出现的大图，
    // 从而排除几乎立刻出现的“已上传选区”预览。
    const pool = stronglyGenerated.length
      ? stronglyGenerated
      : ready.filter((img) =>
          elapsedMs >= 6000 &&
          (firstSeen.get(img.src) || 0) >= 6000 &&
          img.naturalWidth >= 512 &&
          img.naturalHeight >= 512 &&
          /^https?:/i.test(img.src) &&
          /flow[_-]?imagex|byteimg\.com|imagex/i.test(img.src) &&
          !/cthumb|thumbnail/i.test(img.src) &&
          !/avatar|emoji|icon|logo|favicon/i.test(img.src + " " + img.alt)
        );
    // 聊天区通常先显示 288×384 的 cthumb 缩略图，点开后才加载同一张图的 cgen 原图。
    // 缩略图只用于触发原图，绝不作为最终回传结果。
    const previews = ready
      .filter((img) =>
        /rc_gen_image/i.test(img.src) &&
        !pool.includes(img) &&
        (/cthumb|thumb/i.test(img.src) || img.naturalWidth < 512 || img.naturalHeight < 512)
      )
      .sort((a, b) => scoreDoubaoImage(a) - scoreDoubaoImage(b));
    const ranked = pool
      .map((img) => ({ img, score: scoreDoubaoImage(img) }))
      .sort((a, b) => (a.score - b.score) || (a.img.index - b.img.index));
    return {
      picked: ranked[ranked.length - 1] || null,
      preview: previews[previews.length - 1] || null,
      stats: {
        total: images.length,
        baseline: known.size,
        fresh: fresh.length,
        ready: ready.length,
        strong: stronglyGenerated.length,
        previews: previews.length,
        top: ranked.slice(-3).map(({ img, score }) => ({
          score,
          size: `${img.naturalWidth}x${img.naturalHeight}`,
          src: shortSource(img.src),
        })),
      },
    };
  }

  const scored = ready
    .map((img) => ({ img, score: scoreOtherImage(host, img) }))
    .filter(({ score }) => score >= 80)
    .sort((a, b) => (a.score - b.score) || (a.img.index - b.img.index));
  return {
    picked: scored[scored.length - 1] || null,
    stats: {
      total: images.length,
      baseline: known.size,
      fresh: fresh.length,
      ready: ready.length,
      top: scored.slice(-3).map(({ img, score }) => ({
        score,
        size: `${img.naturalWidth}x${img.naturalHeight}`,
        src: shortSource(img.src),
      })),
    },
  };
}

function dataUrlToBytes(dataUrl) {
  const match = String(dataUrl || "").match(/^data:([^;,]+)?(?:;charset=[^;,]+)?;base64,(.*)$/s);
  if (!match) throw new Error("页面返回的图片数据格式不对");
  const binary = atob(match[2]);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return { bytes: bytes.buffer, mime: match[1] || "application/octet-stream" };
}

async function fetchInPageAsBase64(tabId, src) {
  const [{ result }] = await chrome.scripting.executeScript({
    target: { tabId },
    func: async (url) => {
      try {
        const r = await fetch(url, { cache: "no-store" });
        if (!r.ok) return { ok: false, error: `fetch HTTP ${r.status}` };
        const blob = await r.blob();
        if (!blob.size) return { ok: false, error: "empty blob" };
        const b64 = await new Promise((res, rej) => {
          const fr = new FileReader();
          fr.onload = () => res(fr.result);
          fr.onerror = () => rej(fr.error || new Error("FileReader failed"));
          fr.readAsDataURL(blob);
        });
        return { ok: true, base64: b64 };
      } catch (e) {
        return { ok: false, error: e.message };
      }
    },
    args: [src],
  });
  return result;
}

async function canvasInPageAsBase64(tabId, targetSrc) {
  try {
    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId },
      func: (src) => {
        try {
          const img = [...document.querySelectorAll("img")]
            .find((i) => (i.currentSrc || i.src) === src);
          if (!img) return { ok: false, error: "no target img" };
          if (!img.complete || !img.naturalWidth) return { ok: false, error: "img not loaded" };
          const c = document.createElement("canvas");
          c.width = img.naturalWidth;
          c.height = img.naturalHeight;
          c.getContext("2d").drawImage(img, 0, 0);
          return { ok: true, base64: c.toDataURL("image/png") };
        } catch (e) {
          return { ok: false, error: e.message };
        }
      },
      args: [targetSrc],
    });
    return result;
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

async function fetchInBackgroundAsBytes(src) {
  const r = await fetch(src, { cache: "no-store" });
  if (!r.ok) throw new Error(`背景 fetch HTTP ${r.status}`);
  const blob = await r.blob();
  if (!blob.size) throw new Error("背景 fetch 返回空内容");
  return { bytes: await blob.arrayBuffer(), mime: blob.type || "application/octet-stream" };
}

async function downloadImage(tabId, src) {
  const errors = [];
  if (/^https?:/i.test(src)) {
    try { return await fetchInBackgroundAsBytes(src); }
    catch (e) { errors.push("背景: " + e.message); }
  }
  try {
    const res = await fetchInPageAsBase64(tabId, src);
    if (res?.ok && res.base64) return dataUrlToBytes(res.base64);
    errors.push("页面: " + (res?.error || "无数据"));
  } catch (e) {
    errors.push("页面: " + e.message);
  }
  try {
    const res = await canvasInPageAsBase64(tabId, src);
    if (res?.ok && res.base64) return dataUrlToBytes(res.base64);
    errors.push("画布: " + (res?.error || "无数据"));
  } catch (e) {
    errors.push("画布: " + e.message);
  }
  throw new Error(errors.join("；"));
}

async function openDoubaoOriginal(tabId, previewSrc, attempt) {
  const [{ result }] = await chrome.scripting.executeScript({
    target: { tabId },
    func: (src, tryCount) => {
      const id = (src.match(/rc_gen_image\/([a-f0-9]{32})/i) || [])[1] || "";
      const resourceUrl = performance.getEntriesByType("resource")
        .map((entry) => entry.name)
        .find((url) => id && url.includes(id) && /cgen/i.test(url) && !/cthumb|thumb/i.test(url));
      if (resourceUrl) return { ok: true, resourceUrl, alreadyLoaded: true };

      const images = [...document.images];
      const img = images.find((item) => (item.currentSrc || item.src) === src);
      if (!img) return { ok: false, error: "缩略图节点已消失" };
      const loadedOriginal = images.find((item) => {
        const s = item.currentSrc || item.src || "";
        return id && s.includes(id) && /cgen/i.test(s) && !/cthumb|thumb/i.test(s);
      });
      if (loadedOriginal) return { ok: true, resourceUrl: loadedOriginal.currentSrc || loadedOriginal.src, alreadyLoaded: true };

      try { img.scrollIntoView({ block: "center", inline: "center" }); } catch (_) {}
      let target = img;
      if (tryCount === 2) target = img.closest('button, a, [role="button"]') || img.parentElement || img;
      const rect = target.getBoundingClientRect();
      const init = {
        bubbles: true,
        cancelable: true,
        view: window,
        clientX: rect.left + Math.min(rect.width / 2, 80),
        clientY: rect.top + Math.min(rect.height / 2, 80),
      };
      try {
        if (tryCount >= 3) {
          target.dispatchEvent(new PointerEvent("pointerdown", init));
          target.dispatchEvent(new MouseEvent("mousedown", init));
          target.dispatchEvent(new PointerEvent("pointerup", init));
          target.dispatchEvent(new MouseEvent("mouseup", init));
          target.dispatchEvent(new MouseEvent("click", init));
        } else {
          target.click();
        }
        return { ok: true, clickedTag: target.tagName, attempt: tryCount };
      } catch (e) {
        return { ok: false, error: e.message };
      }
    },
    args: [previewSrc, attempt],
  });
  return result || { ok: false, error: "无法打开豆包原图" };
}

async function sendResultBack(jobId, bytes, mime) {
  const r = await fetch(`${BRIDGE_URL}/result`, {
    method: "POST",
    headers: {
      "Content-Type": "application/octet-stream",
      "X-Job-Id": jobId,
      "X-Image-Mime": mime || "application/octet-stream",
    },
    body: bytes,
  });
  const text = await r.text();
  let data = null;
  try { data = JSON.parse(text); } catch (_) {}
  if (!r.ok || !data?.ok) {
    throw new Error(`结果回传失败 HTTP ${r.status}: ${data?.error || text.slice(0, 120)}`);
  }
  return data;
}

async function waitAndGrab(tabId, host, jobId, baseline, timeoutMs = RESULT_TIMEOUT_MS) {
  const start = Date.now();
  let lastError = null;
  let lastMessage = "";
  let lastReportAt = 0;
  const firstSeen = new Map();
  const openAttempts = new Map();
  let lastPreview = null;

  console.log("[waitAndGrab] 开始等待", jobId, host, "发送前图片数 =", baseline?.total ?? "unknown");
  await reportProgress(jobId, "waiting_result", {
    message: "等待页面生成图片…",
    detail: { host, baselineImages: baseline?.total ?? null, phase: "started" },
  });

  while (Date.now() - start < timeoutMs) {
    await new Promise((r) => setTimeout(r, 2500));
    const elapsedMs = Date.now() - start;
    let stats = null;
    let picked = null;
    let preview = null;

    try {
      const images = await collectPageImages(tabId);
      for (const img of images) {
        if (!firstSeen.has(img.src)) firstSeen.set(img.src, elapsedMs);
      }
      const choice = chooseGeneratedImage(host, images, baseline, elapsedMs, firstSeen);
      stats = choice.stats;
      picked = choice.picked?.img || null;
      preview = choice.preview || null;
    } catch (e) {
      lastError = "扫描页面失败: " + e.message;
    }

    if (!picked && preview && host.includes("doubao.com")) {
      lastPreview = preview;
      const id = (preview.src.match(/rc_gen_image\/([a-f0-9]{32})/i) || [])[1] || preview.src;
      const state = openAttempts.get(id) || { count: 0, firstAt: elapsedMs, lastAt: 0, lastResult: null };
      openAttempts.set(id, state);
      try {
        // 豆包聊天区先加载 cthumb 缩略图；打开大图后页面才会请求 cgen 原始图。
        // 先给页面 1.5 秒自行升级原图的时间，未升级再尝试点开大图。
        if (state.count < 3 && elapsedMs - state.firstAt >= 1500 && Date.now() - state.lastAt >= 2000) {
          state.count += 1;
          state.lastAt = Date.now();
          state.lastResult = await openDoubaoOriginal(tabId, preview.src, state.count);
          console.log("[doubao] 请求原图", state.count, state.lastResult);
        }
        if (state.lastResult?.resourceUrl) {
          picked = {
            index: preview.index,
            src: state.lastResult.resourceUrl,
            naturalWidth: 0,
            naturalHeight: 0,
            fromResourceEntry: true,
          };
        }
      } catch (e) {
        lastError = "打开豆包原图失败: " + e.message;
      }
    }

    if (picked) {
      try {
        const file = await downloadImage(tabId, picked.src);
        const pickedSize = picked.naturalWidth
          ? `${picked.naturalWidth}x${picked.naturalHeight}`
          : "原图资源";
        await reportProgress(jobId, "waiting_result", {
          message: `已定位${pickedSize === "原图资源" ? "原图" : "高清原图"}，正在回传…`,
          detail: {
            host,
            elapsedMs,
            phase: "returning",
            baselineImages: baseline?.total ?? null,
            picked: shortSource(picked.src),
            pickedSize,
            preview: lastPreview ? shortSource(lastPreview.src) : null,
            openAttempts: [...openAttempts.values()].map((item) => ({
              count: item.count,
              alreadyLoaded: Boolean(item.lastResult?.alreadyLoaded),
              clickedTag: item.lastResult?.clickedTag || null,
              error: item.lastResult?.error || null,
            })),
            stats,
            lastError,
          },
        });
        await sendResultBack(jobId, file.bytes, file.mime);
        await chrome.storage.local.set({
          lastStatus: `已取回高清原图 (${(file.bytes.byteLength / 1024).toFixed(0)} KB)`,
          lastTime: new Date().toLocaleTimeString(),
        });
        console.log("[bridge] 原图已回传", jobId, shortSource(picked.src), pickedSize, file.bytes.byteLength);
        return;
      } catch (e) {
        lastError = e.message;
        console.warn("[waitAndGrab] 已找到图但回传失败，将重试:", e.message);
      }
    }

    const message = picked
      ? `找到候选图，下载/回传重试中：${lastError || ""}`
      : preview
        ? `已发现 ${preview.naturalWidth}×${preview.naturalHeight} 缩略图，正在获取原图…`
      : `等待生成图… 页面 ${stats?.total ?? "?"} 张，新增可显示大图 ${stats?.ready ?? 0} 张`;

    if ((message !== lastMessage && Date.now() - lastReportAt >= 5000) || Date.now() - lastReportAt >= 15000) {
      lastMessage = message;
      lastReportAt = Date.now();
      await reportProgress(jobId, "waiting_result", {
        message,
        error: picked ? lastError : null,
        detail: {
          host,
          elapsedMs,
          phase: picked ? "downloading" : "waiting",
          baselineImages: baseline?.total ?? null,
          picked: picked ? shortSource(picked.src) : null,
          preview: lastPreview ? shortSource(lastPreview.src) : null,
          previewSize: lastPreview ? `${lastPreview.naturalWidth}x${lastPreview.naturalHeight}` : null,
          openAttempts: [...openAttempts.values()].map((item) => ({
            count: item.count,
            alreadyLoaded: Boolean(item.lastResult?.alreadyLoaded),
            clickedTag: item.lastResult?.clickedTag || null,
            error: item.lastResult?.error || null,
          })),
          stats,
          lastError,
        },
      });
    }
  }

  const timeoutMessage = `等待生成图超时（${Math.round(timeoutMs / 1000)} 秒）`;
  console.warn("[bridge] " + timeoutMessage, jobId, lastError || "");
  await reportProgress(jobId, "timeout", {
    message: timeoutMessage,
    error: lastError || timeoutMessage,
    detail: { host, baselineImages: baseline?.total ?? null, lastError },
  });
  await chrome.storage.local.set({
    lastStatus: timeoutMessage,
    lastTime: new Date().toLocaleTimeString(),
  });
}

async function dispatchJob(job) {
  if (!job || job.status !== "pending" || job.id === lastHandledId || handling) return;
  handling = true;
  console.log("[bridge] 收到任务", job.id);

  try {
    const tab = await getActiveTab();
    if (!tab?.id) {
      console.warn("[bridge] 没有可用的非内部页标签，跳过本次任务");
      return;
    }
    let host = "";
    try {
      host = new URL(tab.url).host;
    } catch (_) {
      console.warn("[bridge] URL 解析失败，跳过:", tab.url);
      return;
    }

    const allowed = ALLOWED_HOSTS.some((h) => host === h || host.endsWith("." + h));
    if (!allowed) {
      console.warn("[bridge] 非目标站点，跳过:", tab.url);
      return;
    }

    const cfg = await chrome.storage.local.get({
      fileSelector: 'input[type="file"]',
      promptSelector: 'textarea, div[contenteditable="true"]',
      autoSubmit: false,
    });
    const shouldAutoSubmit = Boolean(job.autoSubmit || cfg.autoSubmit);

    const imagesWithB64 = [];
    for (const img of (job.images || [])) {
      try {
        const b64 = await fetchImageAsBase64(img);
        imagesWithB64.push({ name: img.name || img.file || "image.png", base64: b64 });
      } catch (e) {
        console.warn("[bridge] 图片获取失败，跳过:", e.message);
      }
    }

    // 必须在提交之前记下页面已有的图片；提交后再记会把本轮回答算进“旧图”。
    const baseline = shouldAutoSubmit ? await snapshotBeforeSend(tab.id) : null;
    const jobForInject = { ...job, images: imagesWithB64 };

    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: injectIntoPage,
      args: [jobForInject, cfg],
    });

    const injected = result || {};
    const ok = Boolean(injected.ok);
    const err = injected.error || null;
    const submitted = Boolean(injected.submitted);
    const uploaded = Boolean(injected.uploaded);
    const message = ok
      ? submitted
        ? `已填入并提交 (${imagesWithB64.length} 图)，等待生成`
        : `已填入 (${imagesWithB64.length} 图)，未自动提交`
      : null;

    lastHandledId = job.id;
    await chrome.storage.local.set({
      lastStatus: ok ? message : `失败: ${err}`,
      lastTime: new Date().toLocaleTimeString(),
    });

    await ackJob(job.id, ok, err, message);

    if (ok && submitted) {
      waitAndGrab(tab.id, host, job.id, baseline).catch((e) => {
        console.error("[waitAndGrab] 异常退出", e);
        reportProgress(job.id, "error", { message: "等待结果时异常", error: e.message });
      });
    }
    console.log("[bridge] 注入结果", job.id, { ok, uploaded, submitted, baseline: baseline?.total });
  } catch (err) {
    console.error("[bridge] 处理失败", err);
    await ackJob(job.id, false, err.message, "扩展处理失败");
  } finally {
    handling = false;
  }
}

function injectIntoPage(job, cfg) {
  const dataUrlToFile = (dataUrl, filename) => {
    const parts = dataUrl.split(",");
    const mime = (parts[0].match(/data:(.*?);base64/) || [])[1] || "image/png";
    const bin = atob(parts[1]);
    const buf = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
    return new File([buf], filename, { type: mime });
  };

  try {
    let uploaded = false;
    let submitted = false;
    let promptFilled = false;

    if (job.images && job.images.length > 0) {
      const fileInput = document.querySelector(cfg.fileSelector);
      const dt = new DataTransfer();
      job.images.forEach((img, idx) => {
        dt.items.add(dataUrlToFile(img.base64, img.name || `ps_sel_${idx + 1}.png`));
      });

      if (fileInput) {
        fileInput.files = dt.files;
        fileInput.dispatchEvent(new Event("change", { bubbles: true }));
        fileInput.dispatchEvent(new Event("input", { bubbles: true }));
        uploaded = true;
      } else {
        const dropTarget = document.querySelector('[class*="upload"], [class*="drop"], main') || document.body;
        dropTarget.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
        uploaded = true;
      }
    }

    if (job.prompt) {
      const el = document.querySelector(cfg.promptSelector);
      if (el) {
        el.focus();
        if (el.tagName === "TEXTAREA" || el.tagName === "INPUT") {
          const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
          if (setter) setter.call(el, job.prompt);
          else el.value = job.prompt;
          el.dispatchEvent(new Event("input", { bubbles: true }));
          el.dispatchEvent(new Event("change", { bubbles: true }));
        } else if (el.isContentEditable) {
          el.textContent = job.prompt;
          el.dispatchEvent(new InputEvent("input", { bubbles: true, data: job.prompt }));
        }
        promptFilled = true;

        if (cfg.autoSubmit || job.autoSubmit) {
          submitted = true;
          const fireEnter = () => {
            const opts = { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true };
            el.dispatchEvent(new KeyboardEvent("keydown", opts));
            el.dispatchEvent(new KeyboardEvent("keypress", opts));
            el.dispatchEvent(new KeyboardEvent("keyup", opts));
          };
          setTimeout(() => {
            el.focus();
            fireEnter();
            setTimeout(fireEnter, 150);
          }, 800);
        }
      }
    }

    return { ok: true, uploaded, promptFilled, submitted };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

// ===== SSE 连接 =====
function connectSSE() {
  if (es) {
    try { es.close(); } catch (_) {}
    es = null;
  }

  es = new EventSource(`${BRIDGE_URL}/events`);

  es.onopen = () => console.log("[bridge] SSE 已连接");
  es.onerror = () => {
    console.warn("[bridge] SSE 断开，准备重连");
    try { es.close(); } catch (_) {}
    es = null;
    setTimeout(connectSSE, 1500);
  };

  es.addEventListener("job", (ev) => {
    try {
      const data = JSON.parse(ev.data);
      if (data?.job?.status === "pending") {
        dispatchJob(data.job);
      }
    } catch (err) {
      console.warn("[bridge] SSE 解析失败", err);
    }
  });
}

async function fallbackPoll() {
  try {
    const r = await fetch(`${BRIDGE_URL}/latest`, { cache: "no-store" });
    const data = await r.json();
    if (data?.job?.status === "pending") {
      await dispatchJob(data.job);
    }
  } catch (_) {}
}

chrome.runtime.onInstalled.addListener(() => {
  connectSSE();
  fallbackPoll();
});
chrome.runtime.onStartup.addListener(() => {
  connectSSE();
  fallbackPoll();
});

connectSSE();
setInterval(fallbackPoll, 10000);

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === "poll_now") {
    fallbackPoll().then(() => sendResponse({ ok: true }));
    return true;
  }
});
