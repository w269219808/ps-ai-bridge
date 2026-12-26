const BRIDGE_URL = "http://127.0.0.1:19888";
let lastHandledId = null;
let handling = false;
let es = null;
const ALLOWED_HOSTS = [
  "doubao.com",
  "chatgpt.com",
  "openai.com",
  "gemini.google.com",
  "create.qianwen.com",
  "127.0.0.1:7860", // 本地 SD WebUI，可按需加
];
async function getActiveTab() {
  const isInternal = (url) =>
    /^(chrome|edge|about|devtools|view-source|chrome-extension|moz-extension):/i.test(url || "");

  // 1. 优先拿最后聚焦窗口的活动标签
  const [focused] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  const focusedUrl = focused?.url || focused?.pendingUrl || "";
  if (focused?.id && !isInternal(focusedUrl)) {
    return focused;
  }

  // 2. 如果是 chrome:// 或拿不到，就从所有窗口的 active 标签里挑最近访问的非内部页
  const allActive = await chrome.tabs.query({ active: true });
  const candidates = allActive
    .filter((t) => {
      const u = t.url || t.pendingUrl || "";
      return t.id && !isInternal(u);
    })
    .sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0));

  return candidates[0] || null;
}


async function ackJob(id, ok, error = null) {
  try {
    await fetch(`${BRIDGE_URL}/ack`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id, status: ok ? "done" : "error", ok, error }),
    });
  } catch (_) {}
}

async function dispatchJob(job) {
  if (!job || job.status !== "pending" || job.id === lastHandledId || handling) return;
  handling = true;
  console.log("[bridge] 收到任务", job.id);

  try {
    const tab = await getActiveTab();
    
    if (!tab?.id) {
      console.warn("[bridge] 没有可用的非内部页标签，跳过本次任务");
      return; // 不 ack，等下一次
    }
    let host = "";
    try {
      host = new URL(tab.url).host;
    } catch (_) {
      console.warn("[bridge] URL 解析失败，跳过:", tab.url);
      return;
    }

    const allowed = ALLOWED_HOSTS.some(h => host === h || host.endsWith("." + h));
    if (!allowed) {
      console.warn("[bridge] 非目标站点，跳过:", tab.url);
      return;
    }

    const cfg = await chrome.storage.local.get({
      fileSelector: 'input[type="file"]',
      promptSelector: 'textarea, div[contenteditable="true"]',
      autoSubmit: false,
    });

    const [{ result }] = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: injectIntoPage,
      args: [job, cfg],
    });

    const ok = Boolean(result?.ok);
    const err = result?.error || null;

    lastHandledId = job.id;
    await chrome.storage.local.set({
      lastStatus: ok ? `已填入 (${job.images?.length || 0} 图)` : `失败: ${err}`,
      lastTime: new Date().toLocaleTimeString(),
    });

    await ackJob(job.id, ok, err);
  } catch (err) {
    console.error("[bridge] 处理失败", err);
    await ackJob(job.id, false, err.message);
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
      } else {
        const dropTarget = document.querySelector('[class*="upload"], [class*="drop"], main') || document.body;
        dropTarget.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dt }));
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

        if (cfg.autoSubmit || job.autoSubmit) {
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

    return { ok: true };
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
  es.onerror = (e) => {
    console.warn("[bridge] SSE 断开，准备重连", e);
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

// 低频兜底，防止 SSE 极端情况下漏消息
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