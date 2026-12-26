const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const PORT = Number(process.env.BRIDGE_PORT || 19888);
const HOST = "127.0.0.1";
const INBOX_DIR = path.join(__dirname, "inbox");
fs.mkdirSync(INBOX_DIR, { recursive: true });

let latestJob = null;
const jobs = new Map();
const processing = new Set();

// ===== SSE 客户端集合 =====
const sseClients = new Set();

function broadcastJob(job) {
  const payload = `event: job\ndata: ${JSON.stringify({ job })}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(payload);
    } catch (_) {
      sseClients.delete(res);
    }
  }
}

function enqueueBridgeJob(payload) {
  const id = crypto.randomBytes(6).toString("hex");
  const job = {
    id,
    status: "pending",
    createdAt: new Date().toISOString(),
    prompt: payload.prompt || "",
    autoSubmit: Boolean(payload.autoSubmit),
    images: Array.isArray(payload.images) ? payload.images : []
  };
  latestJob = job;
  jobs.set(id, job);
  broadcastJob(job); // 入队即推送
  return job;
}

function setCors(res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        resolve(raw ? JSON.parse(raw) : {});
      } catch (err) {
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

const server = http.createServer(async (req, res) => {
  setCors(res);
  if (req.method === "OPTIONS") {
    res.writeHead(204);
    return res.end();
  }

  const urlPath = (req.url || "/").split("?")[0];

  // ===== SSE 长连接 =====
  if (req.method === "GET" && urlPath === "/events") {
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "Connection": "keep-alive",
      "Access-Control-Allow-Origin": "*",
      "X-Accel-Buffering": "no"
    });
    res.write("retry: 1500\n\n");
    // 连接建立时如果已有 pending 任务，立即补发一次
    if (latestJob && latestJob.status === "pending") {
      res.write(`event: job\ndata: ${JSON.stringify({ job: latestJob })}\n\n`);
    }
    sseClients.add(res);

    const keepAlive = setInterval(() => {
      try { res.write(": ping\n\n"); } catch (_) {}
    }, 15000);

    req.on("close", () => {
      clearInterval(keepAlive);
      sseClients.delete(res);
    });
    return;
  }

  if (req.method === "GET" && urlPath === "/latest") {
    res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
    return res.end(JSON.stringify({ job: latestJob }));
  }

  if (req.method === "POST" && urlPath === "/push") {
    try {
      const body = await readJsonBody(req);
      const job = enqueueBridgeJob(body);
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      return res.end(JSON.stringify({ ok: true, id: job.id }));
    } catch (err) {
      res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
      return res.end(JSON.stringify({ ok: false, error: err.message }));
    }
  }

  if (req.method === "POST" && urlPath === "/ack") {
    try {
      const body = await readJsonBody(req);
      const job = body.id ? jobs.get(body.id) : latestJob;
      if (job) {
        job.status = body.status || (body.ok === false ? "error" : "done");
        if (body.error) job.error = body.error;
      }
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      return res.end(JSON.stringify({ ok: true }));
    } catch (err) {
      res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
      return res.end(JSON.stringify({ ok: false, error: err.message }));
    }
  }

  res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify({ ok: false, error: "Not found" }));
});

function tryConsumeJob(jsonPath) {
  const base = path.basename(jsonPath);
  if (!base.endsWith(".json") || base.startsWith(".") || processing.has(jsonPath)) return;
  processing.add(jsonPath);

  setTimeout(() => {
    try {
      if (!fs.existsSync(jsonPath)) return;
      const raw = fs.readFileSync(jsonPath, "utf8");
      const meta = JSON.parse(raw);

      const images = (meta.images || [])
        .map((img) => {
          if (img.base64) return img;
          const imgPath = path.join(INBOX_DIR, path.basename(img.file || ""));
          if (!fs.existsSync(imgPath)) return null;
          const b64 = fs.readFileSync(imgPath).toString("base64");
          try { fs.unlinkSync(imgPath); } catch (_) {}
          return {
            name: img.name || path.basename(imgPath),
            base64: `data:image/png;base64,${b64}`
          };
        })
        .filter(Boolean);

      const job = enqueueBridgeJob({
        prompt: meta.prompt || "",
        autoSubmit: Boolean(meta.autoSubmit),
        images
      });

      try { fs.unlinkSync(jsonPath); } catch (_) {}
      console.log("[inbox] 已入队:", job.id);
    } catch (err) {
      console.error("[inbox] 处理失败:", base, err.message);
    } finally {
      processing.delete(jsonPath);
    }
  }, 120);
}

function scanInbox() {
  for (const name of fs.readdirSync(INBOX_DIR)) {
    if (name.endsWith(".json")) {
      tryConsumeJob(path.join(INBOX_DIR, name));
    }
  }
}

fs.watch(INBOX_DIR, (_, filename) => {
  if (filename && filename.endsWith(".json")) {
    tryConsumeJob(path.join(INBOX_DIR, filename));
  }
});

setInterval(scanInbox, 1500);
scanInbox();

server.listen(PORT, HOST, () => {
  console.log(`[bridge] http://${HOST}:${PORT}`);
  console.log(`[inbox] 监听目录: ${INBOX_DIR}`);
  console.log(`[sse] 事件流: http://${HOST}:${PORT}/events`);
});