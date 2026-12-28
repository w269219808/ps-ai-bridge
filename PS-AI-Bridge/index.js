const { app, core, imaging } = require("photoshop");
const uxp = require("uxp");
const fs = uxp.storage.localFileSystem;
const $ = (id) => document.getElementById(id);

let inboxFolderCache = null;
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
function bufferToDataUrl(buf) {
  const bytes = new Uint8Array(buf);
  const blob = new Blob([bytes], { type: "image/png" });
  return URL.createObjectURL(blob);
}

function showPreview(buffer) {
  const img = $("previewImg");
  const hint = $("previewHint");
  if (!img || !hint) return;
  if (img.src.startsWith("blob:")) URL.revokeObjectURL(img.src);
  img.src = bufferToDataUrl(buffer);
  img.style.display = "block";
  hint.style.display = "none";
}

async function onSend() {
  try {
    const inbox = getInboxFolder();
    setStatus("正在读取选区像素...");

    const { buffer, width, height } = await readSelectionAsPngBuffer();
    currentWidth = width;
    currentHeight = height;

    showPreview(buffer);
    setStatus("正在写入 inbox...");

    const stamp = Date.now();
    const imgRealName = `ps_selection_${stamp}.png`;
    const jsonRealName = `job_${stamp}.json`;
    const imgTmpName = imgRealName + ".tmp";
    const jsonTmpName = jsonRealName + ".tmp";

    // 第一步：写入图片临时文件 *.png.tmp
    const imgTmpEntry = await inbox.createFile(imgTmpName, { overwrite: true });
    await imgTmpEntry.write(buffer, { format: uxp.storage.formats.binary });

    // 第二步：写入json临时文件 *.json.tmp
    const jobTmpEntry = await inbox.createFile(jsonTmpName, { overwrite: true });
    const jobJson = JSON.stringify({
      prompt: ($("prompt") && $("prompt").value || "").trim(),
      autoSubmit: Boolean($("autoSubmit") && $("autoSubmit").checked),
      images: [{ name: "ps_selection.png", file: imgRealName }]
    });
    await jobTmpEntry.write(jobJson, { format: uxp.storage.formats.utf8 });

    // ✅全部写完，原子重命名去掉.tmp后缀，中转服务只会看到完整文件
    await imgTmpEntry.rename(imgRealName);
    await jobTmpEntry.rename(jsonRealName);

    setStatus(`已写入 inbox ✓ (${new Date().toLocaleTimeString()})`);
  } catch (err) {
    showErr(err);
  }
}

document.addEventListener("DOMContentLoaded", () => {
  const pickBtn = $("pickFolderBtn");
  const sendBtn = $("sendBtn");
  if (pickBtn) pickBtn.addEventListener("click", pickInboxFolder);
  if (!sendBtn) {
    setStatus("找不到 #sendBtn", true);
    return;
  }
  sendBtn.addEventListener("click", onSend);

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
