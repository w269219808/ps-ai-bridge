const { app, core, imaging } = require("photoshop");
const uxp = require("uxp");
const fs = uxp.storage.localFileSystem;

const $ = (id) => document.getElementById(id);

let inboxFolderCache = null;
let currentBase64 = null;
let currentWidth = 0;
let currentHeight = 0;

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

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/**
 * 用 Imaging API 读取当前文档选区（若无选区则读整张文档）的像素，
 * 完全不创建临时文档，因此画布不会闪烁。
 * 返回 PNG 的 base64 字符串。
 */
async function readSelectionAsPngBase64() {
  const doc = app.activeDocument;
  if (!doc) throw new Error("请先打开一张图片");

  return await core.executeAsModal(async () => {
    const docWidth = Math.round(doc.width);
    const docHeight = Math.round(doc.height);

    // 1. 获取选区边界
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
    if (width <= 0 || height <= 0) {
      throw new Error("选区为空");
    }

    // 2. 按选区读取像素（RGBA）
    const pixelRes = await imaging.getPixels({
      documentID: doc.id,
      sourceBounds: bounds,
      colorSpace: "RGB",
      targetSize: { width, height },
      applyAlpha: true
    });

    const imageData = pixelRes.imageData;
    const components = imageData.components; // 4 = RGBA
    const raw = await imageData.getData({ chunky: true });

    // 3. 转成 ImageData 并编码为 PNG base64
    const tempData = await imaging.createImageDataFromBuffer(raw, {
      width,
      height,
      components,
      colorSpace: "RGB"
    });

    const base64 = await imaging.encodeImageData({
      imageData: tempData,
      base64: true
    });

    imageData.dispose();
    tempData.dispose();

    return { base64, width, height };
  }, { commandName: "Read Selection Pixels" });
}

function showPreview(base64) {
  const img = $("previewImg");
  const hint = $("previewHint");
  if (!img || !hint) return;
  img.src = "data:image/png;base64," + base64;
  img.style.display = "block";
  hint.style.display = "none";
}

async function onSend() {
  try {
    const inbox = getInboxFolder();

    setStatus("正在读取选区像素...");
    const { base64, width, height } = await readSelectionAsPngBase64();

    currentBase64 = base64;
    currentWidth = width;
    currentHeight = height;
    showPreview(base64);

    setStatus("正在写入 inbox...");
    const stamp = Date.now();
    const imgName = `ps_selection_${stamp}.png`;
    const jsonName = `job_${stamp}.json`;

    const imgEntry = await inbox.createFile(imgName, { overwrite: true });
    const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
    await imgEntry.write(bytes.buffer, { format: uxp.storage.formats.binary });

    const jobEntry = await inbox.createFile(jsonName, { overwrite: true });
    await jobEntry.write(JSON.stringify({
      prompt: ($("prompt") && $("prompt").value || "").trim(),
      autoSubmit: Boolean($("autoSubmit") && $("autoSubmit").checked),
      images: [{ name: "ps_selection.png", file: imgName }]
    }), { format: uxp.storage.formats.utf8 });

    setStatus(`已写入 inbox ✓ (${new Date().toLocaleTimeString()})`);
  } catch (err) {
    showErr(err);
  }
}

document.addEventListener("DOMContentLoaded", () => {
  const pickBtn = $("pickFolderBtn");
  const sendBtn = $("sendBtn");

  if (pickBtn) {
    pickBtn.addEventListener("click", pickInboxFolder);
  }

  if (!sendBtn) {
    setStatus("找不到 #sendBtn", true);
    return;
  }
  sendBtn.addEventListener("click", onSend);

  // 预设提示词按钮
  document.querySelectorAll(".presets button").forEach((btn) => {
    btn.addEventListener("click", () => {
      const ta = $("prompt");
      if (ta) ta.value = btn.getAttribute("data-p") || "";
    });
  });
});


document.addEventListener("DOMContentLoaded", () => {
  const pickBtn = $("pickFolderBtn");
  const sendBtn = $("sendBtn");
  const preset = $("presetSelect");
  const promptEl = $("prompt");

  if (pickBtn) pickBtn.addEventListener("click", pickInboxFolder);
  if (sendBtn) sendBtn.addEventListener("click", onSend);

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
