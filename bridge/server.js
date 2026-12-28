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
  broadcastJob(job);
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

function mimeFromName(name) {
  const ext = path.extname(name).toLowerCase();
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".gif") return "image/gif";
  if (ext === ".webp") return "image/webp";
  if (ext === ".bmp") return "image/bmp";
  return "image/png";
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

  // ===== 图片字节流端点（替代 base64）=====
  if (req.method === "GET" && urlPath.startsWith("/image/")) {
    const name = path.basename(decodeURIComponent(urlPath.slice("/image/".length)));
    const imgPath = path.join(INBOX_DIR, name);
    if (!fs.existsSync(imgPath)) {
      res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
      return res.end(JSON.stringify({ ok: false, error: "image not found" }));
    }
    res.writeHead(200, {
      "Content-Type": mimeFromName(name),
      "Cache-Control": "no-store",
      "Content-Length": fs.statSync(imgPath).size
    });
    return fs.createReadStream(imgPath).pipe(res);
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

        // ack 成功后再删图片，此时扩展已消费完
        if (body.ok !== false && Array.isArray(job.images)) {
          for (const im of job.images) {
            if (im.localPath) {
              try { fs.unlinkSync(im.localPath); } catch (_) {}
            }
          }
        }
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
          // 明确不支持 base64，收到就忽略
          if (img.base64) {
            console.warn("[inbox] 收到 base64 图片，已忽略:", img.name);
            return null;
          }
          const fileName = path.basename(img.file || "");
          if (!fileName) return null;
          const imgPath = path.join(INBOX_DIR, fileName);
          if (!fs.existsSync(imgPath)) {
            console.warn("[inbox] 图片文件不存在:", imgPath);
            return null;
          }
          return {
            name: img.name || fileName,
            file: fileName,
            localPath: imgPath,
            url: `http://${HOST}:${PORT}/image/${encodeURIComponent(fileName)}`
          };
        })
        .filter(Boolean);

      const job = enqueueBridgeJob({
        prompt: meta.prompt || "",
        autoSubmit: Boolean(meta.autoSubmit),
        images
      });

      // 只删 json，图片等 /ack 后再删
      try { fs.unlinkSync(jsonPath); } catch (_) {}
      console.log("[inbox] 已入队:", job.id, "图片数:", images.length);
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