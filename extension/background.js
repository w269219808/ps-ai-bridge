const BRIDGE_URL = "http://127.0.0.1:19888";
const RESULT_TIMEOUT_MS = 180000;
let lastHandledId = null;
let handling = false;
let es = null;
const activeWatches = new Set();
const resumeTried = new Set();
const ALLOWED_HOSTS = [
  "doubao.com",
  "chatgpt.com",
  "openai.com",
  "gemini.google.com",
  "create.qianwen.com",
  "www.qianwen.com",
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

async function ackJob(id, ok, error = null, message = null, detail = null) {
  try {
    await fetch(`${BRIDGE_URL}/ack`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id, status: ok ? "filled" : "error", ok, error, message, detail }),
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
      const className = typeof el.className === "string"
        ? el.className
        : (el.getAttribute("class") || "");
      const nearModel = (selector) => {
        try { return Boolean(el.closest(selector)); } catch (_) { return false; }
      };
      let chatGptRole = "";
      try {
        const turn = el.closest("[data-message-author-role]");
        chatGptRole = turn ? (turn.getAttribute("data-message-author-role") || "").toLowerCase() : "";
      } catch (_) {}
      return {
        index,
        src,
        complete: Boolean(el.complete),
        naturalWidth: el.naturalWidth || 0,
        naturalHeight: el.naturalHeight || 0,
        displayWidth: Math.round(rect.width || 0),
        displayHeight: Math.round(rect.height || 0),
        visible: style.display !== "none" && style.visibility !== "hidden" && style.opacity !== "0" &&
          rect.width >= 64 && rect.height >= 64,
        alt: String(el.alt || "").slice(0, 80),
        className: String(className).slice(0, 160),
        inModelResponse: nearModel('model-response, [data-test-id*="model-response"], [class*="model-response"], [class*="response-container"], message-content'),
        inUserMessage: nearModel('user-query, [data-test-id*="user-query"], [class*="user-query"], rich-textarea, input-area-v2, [class*="input-area"]'),
        inGeneratedContainer: nearModel('generated-image, [data-test-id*="generated-image"], [class*="generated-image"]'),
        inChatGptAssistant: chatGptRole === "assistant" || nearModel('[data-message-author-role="assistant"], [data-testid*="assistant-message"]'),
        inChatGptUser: chatGptRole === "user" || nearModel('[data-message-author-role="user"], [data-testid*="user-message"]'),
        inChatGptComposer: nearModel('form[data-type="unified-composer"], #prompt-textarea, [data-testid*="composer"], [class*="composer"]'),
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
  if (/avatar|emoji|icon|logo|favicon/i.test(s + " " + img.alt + " " + (img.className || ""))) score -= 500;
  return score + Math.min(80, Math.floor((img.naturalWidth * img.naturalHeight) / 200000));
}

function scoreOtherImage(host, img) {
  const s = img.src;
  let score = 0;
  if (host.includes("qianwen.com")) {
    if (/dashscope-result|aliyuncs\.com/i.test(s)) score += 600;
    else if (/^blob:/i.test(s)) score += 100;
  } else if (host.includes("gemini.google.com")) {
    if (img.inModelResponse) score += 800;
    if (img.inGeneratedContainer) score += 1000;
    if (/googleusercontent\.com\/gg\/|googleusercontent|gstatic\.com/i.test(s)) score += 420;
    if (/image_generation_content|generated[_-]?image/i.test(s + " " + img.className)) score += 300;
    if (/^(blob:|data:image)/i.test(s)) score += 120;
    // 输入框或用户消息里的 blob 是刚上传的 PS 选区预览，不是 Gemini 的回答。
    if (img.inUserMessage) score -= 2000;
  } else if (host.includes("chatgpt.com") || host.includes("openai.com")) {
    const generatedHint = /已生成.{0,6}(图像|图片|图)|生成(的)?(图像|图片|图)|generated[\s_-]*image/i
      .test((img.alt || "") + " " + (img.className || ""));
    const strongGenerated = Boolean(img.inChatGptAssistant || img.inGeneratedContainer || generatedHint);
    if (img.inChatGptAssistant) score += 1000;
    if (img.inGeneratedContainer) score += 500;
    if (generatedHint) score += 500;
    if (/estuary\/content|oaiusercontent|sdmnt/i.test(s)) score += 420;
    if (/^blob:/i.test(s)) score += 120;
    // 用户消息或输入区里的图是刚上传的 PS 选区预览，不能当生成结果。
    // 但 ChatGPT 生成图节点的祖先 class 也可能误命中 composer，因此明确生成证据优先。
    if ((img.inChatGptUser || img.inChatGptComposer) && !strongGenerated) score -= 2500;
  }
  if (/avatar|emoji|icon|logo|favicon/i.test(s + " " + img.alt + " " + (img.className || ""))) score -= 500;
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

  if (host.includes("gemini.google.com")) {
    const inspected = ready
      .map((img) => ({ img, score: scoreOtherImage(host, img) }))
      .sort((a, b) => (a.img.index - b.img.index) || (a.score - b.score));
    const scored = inspected.filter(({ score }) => score >= 120);
    // Gemini 可能先出现临时 blob 或渐进预览。先等地址/尺寸稳定一轮；
    // blob 只接受提交较久后才首次出现、且已稳定的候选，避免把上传预览当结果；
    // 同时多等几秒，让页面有机会切换到 googleusercontent 的最终图。
    const stable = scored.filter(({ img }) => {
      const firstAt = firstSeen.get(img.src) || 0;
      const age = elapsedMs - (firstSeen.get(img.src) || 0);
      return /^(blob:|data:)/i.test(img.src)
        ? (baseline?.resume ? age >= 5000 : (firstAt >= 5000 && age >= 5000))
        : age >= 2000;
    });
    return {
      picked: stable[stable.length - 1] || null,
      stats: {
        total: images.length,
        baseline: known.size,
        fresh: fresh.length,
        ready: ready.length,
        stable: stable.length,
        inspected: inspected.slice(-8).map(({ img, score }) => ({
          score,
          size: `${img.naturalWidth}x${img.naturalHeight}`,
          display: `${img.displayWidth}x${img.displayHeight}`,
          age: elapsedMs - (firstSeen.get(img.src) || 0),
          firstAt: firstSeen.get(img.src) || 0,
          inModel: Boolean(img.inModelResponse),
          inUser: Boolean(img.inUserMessage),
          generated: Boolean(img.inGeneratedContainer),
          className: String(img.className || "").slice(0, 80),
          alt: String(img.alt || "").slice(0, 60),
          src: shortSource(img.src),
        })),
        top: scored.slice(-3).map(({ img, score }) => ({
          score,
          size: `${img.naturalWidth}x${img.naturalHeight}`,
          inModel: Boolean(img.inModelResponse),
          inUser: Boolean(img.inUserMessage),
          src: shortSource(img.src),
        })),
      },
    };
  }

  if (host.includes("chatgpt.com") || host.includes("openai.com")) {
    const inspected = ready
      .map((img) => ({ img, score: scoreOtherImage(host, img) }))
      .sort((a, b) => (a.img.index - b.img.index) || (a.score - b.score));
    const scored = inspected.filter(({ score }) => score >= 120);
    // ChatGPT 发出消息后会先把上传的选区以 blob 形式显示在用户消息里。
    // 只接受助手回答区或明确标注为生成图的候选；blob 还必须是在提交数秒后
    // 才出现并稳定下来，避免把输入预览当成结果。
    const stable = scored.filter(({ img }) => {
      const firstAt = firstSeen.get(img.src) || 0;
      const age = elapsedMs - firstAt;
      if (/^(blob:|data:)/i.test(img.src)) {
        return age >= 3000 && (Boolean(baseline?.resume) || Boolean(img.inChatGptAssistant) || firstAt >= 5000);
      }
      return age >= 2000;
    });
    return {
      picked: stable[stable.length - 1] || null,
      stats: {
        total: images.length,
        baseline: known.size,
        fresh: fresh.length,
        ready: ready.length,
        stable: stable.length,
        inspected: inspected.slice(-8).map(({ img, score }) => ({
          score,
          size: `${img.naturalWidth}x${img.naturalHeight}`,
          display: `${img.displayWidth}x${img.displayHeight}`,
          age: elapsedMs - (firstSeen.get(img.src) || 0),
          firstAt: firstSeen.get(img.src) || 0,
          assistant: Boolean(img.inChatGptAssistant),
          user: Boolean(img.inChatGptUser),
          composer: Boolean(img.inChatGptComposer),
          generated: Boolean(img.inGeneratedContainer),
          className: String(img.className || "").slice(0, 80),
          alt: String(img.alt || "").slice(0, 60),
          src: shortSource(img.src),
        })),
        top: scored.slice(-3).map(({ img, score }) => ({
          score,
          size: `${img.naturalWidth}x${img.naturalHeight}`,
          assistant: Boolean(img.inChatGptAssistant),
          user: Boolean(img.inChatGptUser),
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

function looksLikeSupportedImage(buffer) {
  const b = new Uint8Array(buffer, 0, Math.min(16, buffer.byteLength));
  if (b.length < 12) return false;
  const ascii = (start, end) => String.fromCharCode(...b.slice(start, end));
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return true;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return true;
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return true;
  if (ascii(0, 3) === "GIF") return true;
  if (ascii(4, 8) === "ftyp" && /^(avif|avis)$/i.test(ascii(8, 12))) return true;
  return false;
}

function geminiOriginalCandidates(src) {
  try {
    const u = new URL(src);
    if (!/(^|\.)googleusercontent\.com$/i.test(u.hostname)) return [src];
    const match = u.pathname.match(/^(.*)=([a-z0-9_-]+)$/i);
    if (!match) return [src];
    const base = `${u.origin}${match[1]}`;
    // Gemini 展示地址常带 =w...-h... 缩略参数；Google 图片 CDN 用 =d / =s0 取原尺寸。
    return [`${base}=d`, `${base}=s0`, src];
  } catch (_) {
    return [src];
  }
}

async function downloadImage(tabId, src) {
  const errors = [];
  if (/googleusercontent\.com/i.test(src)) {
    for (const candidate of geminiOriginalCandidates(src)) {
      try {
        const file = await fetchInBackgroundAsBytes(candidate);
        if (looksLikeSupportedImage(file.bytes)) {
          console.log("[gemini] 下载", candidate === src ? "页面地址" : "原尺寸地址", candidate.length, file.bytes.byteLength);
          return file;
        }
        errors.push("Gemini 原图返回的不是图片");
      } catch (e) {
        errors.push("Gemini 原图: " + e.message);
      }
    }
  }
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

async function runWaitAndGrab(tabId, host, jobId, baseline, timeoutMs = RESULT_TIMEOUT_MS) {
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

async function waitAndGrab(tabId, host, jobId, baseline, timeoutMs = RESULT_TIMEOUT_MS) {
  if (activeWatches.has(jobId)) return;
  activeWatches.add(jobId);
  try {
    await runWaitAndGrab(tabId, host, jobId, baseline, timeoutMs);
  } finally {
    activeWatches.delete(jobId);
  }
}

function debuggerAttach(tabId) {
  return new Promise((resolve, reject) => {
    if (!chrome.debugger || !chrome.debugger.attach) {
      reject(new Error("当前扩展没有 debugger 权限"));
      return;
    }
    try {
      chrome.debugger.attach({ tabId }, "1.3", () => {
        const err = chrome.runtime.lastError;
        if (err) reject(new Error(err.message));
        else resolve();
      });
    } catch (e) {
      reject(e);
    }
  });
}

function debuggerDetach(tabId) {
  return new Promise((resolve) => {
    try {
      chrome.debugger.detach({ tabId }, () => {
        void chrome.runtime.lastError;
        resolve();
      });
    } catch (_) {
      resolve();
    }
  });
}

function debuggerCommand(tabId, method, params = {}) {
  return new Promise((resolve, reject) => {
    chrome.debugger.sendCommand({ tabId }, method, params, (result) => {
      const err = chrome.runtime.lastError;
      if (err) reject(new Error(err.message));
      else resolve(result);
    });
  });
}

async function submitGeminiNatively(tabId, prompt) {
  let attached = false;
  try {
    await debuggerAttach(tabId);
    attached = true;

    // 用真实选区选中编辑器现有内容，随后由浏览器底层 Input.insertText 替换。
    const [{ result: focused }] = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const all = [...document.querySelectorAll('rich-textarea .ql-editor[contenteditable="true"]:not(.ql-clipboard), rich-textarea [role="textbox"][contenteditable="true"]:not(.ql-clipboard), [role="textbox"][contenteditable="true"]:not(.ql-clipboard)')]
          .filter((node) => !node.classList.contains("ql-clipboard") && node.getAttribute("aria-hidden") !== "true");
        const visible = all.filter((node) => {
          const rect = node.getBoundingClientRect();
          const style = getComputedStyle(node);
          return rect.width >= 100 && rect.height >= 14 && style.display !== "none" && style.visibility !== "hidden";
        });
        const el = visible.sort((a, b) => {
          const ra = a.getBoundingClientRect();
          const rb = b.getBoundingClientRect();
          return (rb.width * rb.height) - (ra.width * ra.height);
        })[0] || all[0];
        if (!el) return { ok: false, error: "未找到 Gemini 可见编辑器" };
        el.focus();
        const range = document.createRange();
        range.selectNodeContents(el);
        const selection = window.getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
        return {
          ok: true,
          tag: el.tagName,
          className: String(el.className || "").slice(0, 120),
          ariaLabel: String(el.getAttribute("aria-label") || ""),
        };
      },
    });
    if (!focused?.ok) return { ok: false, error: focused?.error || "无法聚焦 Gemini 编辑器" };

    await debuggerCommand(tabId, "Input.insertText", { text: prompt });
    await new Promise((r) => setTimeout(r, 800));

    const inspect = async () => {
      const [{ result }] = await chrome.scripting.executeScript({
        target: { tabId },
        func: () => {
          const editors = [...document.querySelectorAll('rich-textarea .ql-editor[contenteditable="true"]:not(.ql-clipboard), rich-textarea [role="textbox"][contenteditable="true"]:not(.ql-clipboard), [role="textbox"][contenteditable="true"]:not(.ql-clipboard)')]
            .filter((node) => !node.classList.contains("ql-clipboard") && node.getAttribute("aria-hidden") !== "true");
          const editor = editors.find((node) => {
            const r = node.getBoundingClientRect();
            return r.width >= 100 && r.height >= 14;
          }) || editors[0];
          const remaining = editor ? String(editor.innerText || editor.textContent || "").replace(/\u200b/g, "").trim() : "";
          const buttons = [...document.querySelectorAll('button, [role="button"]')];
          const described = buttons.map((button) => {
            const semanticLabel = [
              button.getAttribute("aria-label"),
              button.getAttribute("title"),
              button.getAttribute("data-test-id"),
              button.innerText,
            ].filter(Boolean).join(" ");
            const className = typeof button.className === "string" ? button.className : "";
            const combined = semanticLabel + " " + className;
            const rect = button.getBoundingClientRect();
            const style = getComputedStyle(button);
            const visible = rect.width > 0 && rect.height > 0 && style.display !== "none" && style.visibility !== "hidden";
            const isStop = /停止回答|停止生成|停止|stop\s*(response|generating|generation)?|cancel|中止|取消生成/i.test(semanticLabel) ||
              /\bstop[-_ ]?button\b/i.test(className);
            const isSend = !isStop && /send[\s_-]*message|send-button|\bsend\b|发送消息|发送|submit/i.test(combined);
            const disabled = Boolean(button.disabled) ||
              button.getAttribute("aria-disabled") === "true" ||
              /(^|\s)(disabled|mat-mdc-button-disabled)(\s|$)/i.test(className);
            return { button, rect, visible, isStop, isSend, disabled, semanticLabel, className };
          });
          const stop = described.find((item) => item.visible && item.isStop);
          if (stop) {
            return {
              remaining,
              buttonFound: false,
              stopButtonFound: true,
              disabled: true,
              label: String(stop.semanticLabel || stop.className).slice(0, 160),
            };
          }
          const send = described.find((item) => item.visible && item.isSend && !item.isStop);
          if (!send) return { remaining, buttonFound: false, stopButtonFound: false, disabled: true, label: "" };
          send.button.scrollIntoView({ block: "nearest", inline: "nearest" });
          const rect = send.button.getBoundingClientRect();
          return {
            remaining,
            buttonFound: true,
            stopButtonFound: false,
            disabled: send.disabled,
            label: String(send.semanticLabel || send.className).slice(0, 160),
            x: rect.left + rect.width / 2,
            y: rect.top + rect.height / 2,
          };
        },
      });
      return result || { remaining: "", buttonFound: false, disabled: true };
    };

    let state = await inspect();
    if (!state.remaining) {
      return { ok: false, error: "浏览器原生输入后编辑器仍为空", editor: focused, state };
    }

    // 等发送按钮真正可用。若页面此时是“停止回答”，说明上一轮还在生成，绝不点击。
    let ready = null;
    for (let attempt = 0; attempt < 20; attempt++) {
      state = await inspect();
      if (state.stopButtonFound) {
        await new Promise((r) => setTimeout(r, 500));
        continue;
      }
      if (state.buttonFound && !state.disabled && Number.isFinite(state.x) && Number.isFinite(state.y)) {
        ready = state;
        break;
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    if (!ready) {
      return {
        ok: true,
        accepted: false,
        diagnostics: {
          method: "debugger-click",
          editor: focused,
          clicks: 0,
          reason: state.stopButtonFound ? "页面正在生成上一轮回答，发送按钮当前是停止按钮" : "发送按钮未就绪",
          label: state.label,
          remainingText: state.remaining.slice(0, 40),
        },
      };
    }

    // 只点击一次。点击后按钮通常会变成“停止回答”或输入框清空，均视为已接受。
    await debuggerCommand(tabId, "Input.dispatchMouseEvent", {
      type: "mouseMoved", x: ready.x, y: ready.y, button: "none",
    });
    await debuggerCommand(tabId, "Input.dispatchMouseEvent", {
      type: "mousePressed", x: ready.x, y: ready.y, button: "left", buttons: 1, clickCount: 1,
    });
    await debuggerCommand(tabId, "Input.dispatchMouseEvent", {
      type: "mouseReleased", x: ready.x, y: ready.y, button: "left", buttons: 0, clickCount: 1,
    });
    await new Promise((r) => setTimeout(r, 1400));
    state = await inspect();
    const accepted = !state.remaining ||
      Boolean(state.stopButtonFound) ||
      Boolean(state.disabled) ||
      !state.buttonFound;
    return {
      ok: true,
      accepted,
      diagnostics: {
        method: "debugger-click",
        editor: focused,
        clicks: 1,
        clickedLabel: ready.label,
        labelAfterClick: state.label,
        promptCleared: !state.remaining,
        stopButtonDetected: Boolean(state.stopButtonFound),
        buttonDisabledAfterClick: Boolean(state.disabled),
        remainingText: state.remaining.slice(0, 40),
      },
    };
  } catch (e) {
    return { ok: false, error: e.message || String(e) };
  } finally {
    if (attached) await debuggerDetach(tabId);
  }
}

async function resumeLatestJobWatch(jobArg = null, { manual = false } = {}) {
  let job = jobArg;
  if (!job) {
    const r = await fetch(`${BRIDGE_URL}/latest`, { cache: "no-store" });
    const data = await r.json();
    job = data?.job;
  }
  if (!job || job.result || resumeTried.has(job.id) || activeWatches.has(job.id)) return false;
  const phase = job.detail?.phase;
  const legacyError = job.status === "error" && (phase === "submitting" || phase === "resuming");
  const manualWaiting = manual &&
    (job.status === "waiting_result" || job.status === "timeout") &&
    (phase === "waiting" || phase === "resuming" || phase === "timeout");
  if (!legacyError && !manualWaiting) return false;

  try {
    const tab = await getActiveTab();
    if (!tab?.id || !tab.url) return false;
    const host = new URL(tab.url).host;
    const supportedHost = host.includes("gemini.google.com") || host.includes("chatgpt.com") || host.includes("openai.com");
    if (!supportedHost || job.detail?.host !== host) return false;
    resumeTried.add(job.id);
    console.log("[gemini] 恢复监听最近任务", job.id);
    await reportProgress(job.id, "waiting_result", {
      message: "已恢复监听，正在查找页面中已经生成的图片…",
      detail: { phase: "resuming", resumedAt: new Date().toISOString(), resume: true },
    });
    waitAndGrab(tab.id, host, job.id, { urls: [], total: 0, resume: true }, 150000).catch((e) => {
      console.error("[resume] 恢复监听异常", e);
    });
    return true;
  } catch (e) {
    console.warn("[resume] 无法恢复监听", e.message);
    return false;
  }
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
    const syntheticNotAccepted = injected.ok &&
      injected.submitted &&
      injected.submitDiagnostics &&
      injected.submitDiagnostics.accepted === false;
    if (syntheticNotAccepted && host.includes("gemini.google.com") && shouldAutoSubmit) {
      console.log("[gemini] 合成点击未被接受，切换浏览器原生输入与鼠标点击", job.id);
      const native = await submitGeminiNatively(tab.id, job.prompt || "");
      if (native.ok) {
        injected.submitMethod = "debugger-click";
        injected.submitted = true;
        injected.promptFilled = Boolean(injected.promptFilled || native.accepted);
        injected.submitDiagnostics = {
          ...injected.submitDiagnostics,
          accepted: Boolean(native.accepted),
          native: native.diagnostics,
        };
      } else {
        injected.submitDiagnostics.nativeRescueError = native.error || "原生输入失败";
      }
    }
    const ok = Boolean(injected.ok);
    const err = injected.error || null;
    const submitted = Boolean(injected.submitted);
    const uploaded = Boolean(injected.uploaded);
    const submitAccepted = injected.submitDiagnostics
      ? injected.submitDiagnostics.accepted !== false
      : true;
    const methodLabel = injected.submitMethod === "click"
      ? "点击发送按钮"
      : injected.submitMethod === "debugger-click"
        ? "原生点击发送"
      : injected.submitMethod === "pending-native"
        ? "原生提交待确认"
      : injected.submitMethod === "enter-fallback"
        ? "回车兜底提交"
        : "提交";
    const message = ok
      ? submitted
        ? `已填入并${methodLabel} (${imagesWithB64.length} 图)，等待生成`
        : `已填入 (${imagesWithB64.length} 图)，未自动提交`
      : null;

    lastHandledId = job.id;
    await chrome.storage.local.set({
      lastStatus: ok ? message : `失败: ${err}`,
      lastTime: new Date().toLocaleTimeString(),
    });

    await ackJob(job.id, ok, err, message, {
      host,
      phase: "submitting",
      uploaded,
      promptFilled: Boolean(injected.promptFilled),
      submitMethod: injected.submitMethod || null,
      submitDiagnostics: injected.submitDiagnostics || null,
    });

    if (ok && !submitted && shouldAutoSubmit) {
      const reason = injected.promptFilled
        ? "未找到可用的发送按钮"
        : "未找到提示词输入框，无法自动提交";
      await reportProgress(job.id, "error", {
        message: "自动提交失败: " + reason,
        error: reason,
        detail: {
          host,
          phase: "injecting",
          uploaded,
          promptFilled: Boolean(injected.promptFilled),
          submitMethod: injected.submitMethod || null,
          submitDiagnostics: injected.submitDiagnostics || null,
        },
      });
    }

    if (ok && submitted && !submitAccepted) {
      const reason = "自动提交尚未被页面确认；会继续监听生成图，也可以现在手动点发送";
      await reportProgress(job.id, "waiting_result", {
        message: "自动提交未确认: " + reason,
        error: null,
        detail: {
          host,
          phase: "submitting",
          uploaded,
          promptFilled: Boolean(injected.promptFilled),
          submitMethod: injected.submitMethod || null,
          submitDiagnostics: injected.submitDiagnostics || null,
        },
      });
    }

    if (ok && submitted) {
      waitAndGrab(tab.id, host, job.id, baseline).catch((e) => {
        console.error("[waitAndGrab] 异常退出", e);
        reportProgress(job.id, "error", { message: "等待结果时异常", error: e.message });
      });
    }
    console.log("[bridge] 注入结果", job.id, {
      ok,
      uploaded,
      submitted,
      submitMethod: injected.submitMethod || null,
      submitDiagnostics: injected.submitDiagnostics || null,
      baseline: baseline?.total,
    });
  } catch (err) {
    console.error("[bridge] 处理失败", err);
    await ackJob(job.id, false, err.message, "扩展处理失败");
  } finally {
    handling = false;
  }
}

async function injectIntoPage(job, cfg) {
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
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
    let submitMethod = null;
    let submitDiagnostics = null;
    const isGemini = /(^|\.)gemini\.google\.com$/i.test(location.hostname);
    const isElementVisible = (node) => {
      if (!node || !node.getBoundingClientRect) return false;
      const rect = node.getBoundingClientRect();
      if (rect.width < 40 || rect.height < 14) return false;
      const style = getComputedStyle(node);
      return style.display !== "none" && style.visibility !== "hidden" && style.opacity !== "0";
    };
    const findPromptElement = (selector) => {
      const preferred = isGemini
        ? [...document.querySelectorAll('rich-textarea [contenteditable="true"], rich-textarea .ql-editor[contenteditable="true"], [role="textbox"][contenteditable="true"]')]
        : [];
      const generic = [...document.querySelectorAll(selector)];
      const visiblePreferred = preferred.filter(isElementVisible);
      const raw = visiblePreferred.length ? visiblePreferred : generic;
      const visible = raw.filter(isElementVisible);
      const pool = visible.length ? visible : raw;
      if (!pool.length) return null;
      const describe = (node) => {
        const rect = node.getBoundingClientRect();
        const className = typeof node.className === "string" ? node.className : (node.getAttribute("class") || "");
        let score = 0;
        if (node.isContentEditable) score += 60;
        const role = node.getAttribute("role") || "";
        if (/textbox/i.test(role)) score += 60;
        if (/ql-editor|rich-textarea/i.test(className) || node.closest("rich-textarea")) score += 140;
        const hint = [node.getAttribute("aria-label"), node.getAttribute("placeholder"), node.getAttribute("data-placeholder")].filter(Boolean).join(" ");
        if (/输入|提示|问问|消息|prompt|message|gemini|ask/i.test(hint)) score += 60;
        if (node.tagName === "TEXTAREA" || node.tagName === "INPUT") score += 30;
        if (/g-recaptcha|clipboard|copy|hidden/i.test(className + " " + role)) score -= 300;
        score += Math.min(50, Math.floor((rect.width * rect.height) / 10000));
        return {
          node,
          score,
          info: {
            tag: node.tagName,
            role,
            ariaLabel: String(node.getAttribute("aria-label") || "").slice(0, 80),
            placeholder: String(node.getAttribute("placeholder") || node.getAttribute("data-placeholder") || "").slice(0, 80),
            className: String(className).slice(0, 120),
            contentEditable: Boolean(node.isContentEditable),
            rect: `${Math.round(rect.width)}x${Math.round(rect.height)}`,
          },
        };
      };
      return pool.map(describe).sort((a, b) => b.score - a.score)[0];
    };
    const readPromptText = (node) => {
      if (!node) return "";
      const raw = node.tagName === "TEXTAREA" || node.tagName === "INPUT"
        ? node.value
        : (node.innerText || node.textContent || "");
      return String(raw || "").replace(/\u200b/g, "").trim();
    };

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
      const promptChoice = findPromptElement(cfg.promptSelector);
      const el = promptChoice && promptChoice.node;
      const promptInfo = promptChoice ? promptChoice.info : null;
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
          // Gemini 使用富文本编辑器。优先用浏览器插入文本，让编辑器内部状态和 DOM 一起更新。
          let inserted = false;
          try {
            const range = document.createRange();
            range.selectNodeContents(el);
            const selection = window.getSelection();
            selection.removeAllRanges();
            selection.addRange(range);
            inserted = document.execCommand("insertText", false, job.prompt);
          } catch (_) {}
          const normalize = (text) => String(text || "").replace(/\s+/g, " ").trim();
          const expected = normalize(job.prompt);
          if (!inserted || !normalize(readPromptText(el)).includes(expected.slice(0, Math.min(expected.length, 24)))) {
            el.textContent = job.prompt;
          }
          // 再发一次 input，确保 Angular/富文本编辑器从当前 DOM 同步内部状态。
          el.dispatchEvent(new InputEvent("input", {
            bubbles: true,
            composed: true,
            inputType: "insertText",
            data: job.prompt,
          }));
        }
        promptFilled = readPromptText(el).length > 0;
        await sleep(250);

        if (cfg.autoSubmit || job.autoSubmit) {
          const fireEnter = () => {
            const opts = { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true };
            el.dispatchEvent(new KeyboardEvent("keydown", opts));
            el.dispatchEvent(new KeyboardEvent("keypress", opts));
            el.dispatchEvent(new KeyboardEvent("keyup", opts));
          };

          if (isGemini) {
            // Gemini 不走页面内合成 click：生成开始后同一个按钮会变成“停止回答”，
            // 重复点击会把刚开始的回答停掉。这里只填好并聚焦编辑器，交给后台的
            // 浏览器原生输入 / 鼠标事件执行一次提交。
            el.focus();
            submitted = true;
            submitMethod = "pending-native";
            submitDiagnostics = {
              accepted: false,
              promptInfo,
              promptScore: promptChoice.score,
              promptTextBeforeClick: readPromptText(el).slice(0, 60),
              reason: "awaiting-native-submit",
            };
          } else {
            submitted = true;
            submitMethod = "enter";
            setTimeout(() => {
              el.focus();
              fireEnter();
              setTimeout(fireEnter, 150);
            }, 800);
          }
        }
      }
    }

    return { ok: true, uploaded, promptFilled, submitted, submitMethod, submitDiagnostics };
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
    } else if (data?.job && !data.job.result && Date.now() - Date.parse(data.job.updatedAt || data.job.createdAt) < 30 * 60 * 1000) {
      // 兼容旧任务：上一版在合成点击未被确认时把任务标成 error 后停止了监听。
      // 重载新版扩展后自动接上，当前页面里已经生成的图仍可被抓回。
      await resumeLatestJobWatch(data.job);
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
fallbackPoll();
setInterval(fallbackPoll, 10000);

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === "poll_now") {
    fallbackPoll().then(() => sendResponse({ ok: true }));
    return true;
  }
  if (msg?.type === "resume_latest") {
    (async () => {
      try {
        const r = await fetch(`${BRIDGE_URL}/latest`, { cache: "no-store" });
        const data = await r.json();
        const job = data?.job;
        if (!job) {
          sendResponse({ ok: false, message: "中转服务里没有可恢复的任务" });
          return;
        }
        if (job.result || job.status === "result_ready") {
          sendResponse({ ok: true, message: "最近任务已有成图，请回 Photoshop 点击“取回最近成图”" });
          return;
        }
        if (activeWatches.has(job.id)) {
          sendResponse({ ok: true, message: "已经在监听这个任务，请保持 Gemini 标签页激活" });
          return;
        }
        resumeTried.delete(job.id);
        const started = await resumeLatestJobWatch(job, { manual: true });
        sendResponse({
          ok: started,
          message: started
            ? "已开始恢复监听，请保持生成图的标签页激活约 5–10 秒"
            : "无法恢复：请先切到显示成图的 Gemini 或 ChatGPT 标签页，再点此按钮",
        });
      } catch (e) {
        sendResponse({ ok: false, message: "恢复失败: " + (e.message || e) });
      }
    })();
    return true;
  }
});
