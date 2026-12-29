const http = require("http");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const PORT = Number(process.env.BRIDGE_PORT || 19888);
const HOST = "127.0.0.1";
const INBOX_DIR = path.join(__dirname, "inbox");
const RESULT_DIR = path.join(__dirname, "results");
fs.mkdirSync(INBOX_DIR, { recursive: true });
fs.mkdirSync(RESULT_DIR, { recursive: true });

let latestJob = null;
const jobs = new Map();
const processing = new Set();
const MAX_RESULT_BYTES = 100 * 1024 * 1024;

// ===== SSE 客户端集合 =====
const sseClients = new Set();

function broadcastJob(job) {
  const payload = `event: job\ndata: ${JSON.stringify({ job: publicJob(job) })}\n\n`;
  for (const res of sseClients) {
    try {
      res.write(payload);
    } catch (_) {
      sseClients.delete(res);
    }
  }
}

function publicJob(job) {
  if (!job) return null;
  return {
    ...job,
    images: (job.images || []).map(({ localPath, ...image }) => image),
  };
}

function setJobState(job, status, { message, error, detail } = {}) {
  if (!job) return;
  // 结果一旦到手，不允许晚到的 ack / progress 把它降级。
  if (job.status === "result_ready" && status !== "result_ready") return;
  job.status = status;
  job.updatedAt = new Date().toISOString();
  if (message !== undefined) job.message = message;
  if (error !== undefined) job.error = error;
  if (detail !== undefined) job.detail = { ...(job.detail || {}), ...detail };
  broadcastJob(job);
  console.log(`[job] ${job.id} -> ${status}${message ? " | " + message : ""}`);
}

function enqueueBridgeJob(payload) {
  const requestedId = String(payload.jobId || "").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 80);
  const id = requestedId || crypto.randomBytes(6).toString("hex");
  const job = {
    id,
    status: "pending",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    message: "等待浏览器扩展领取",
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
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Job-Id, X-Image-Mime");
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

function readRawBody(req, maxBytes = MAX_RESULT_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error("图片过大"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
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

function detectImage(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 32) return null;
  if (buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return {
      mime: "image/png",
      ext: ".png",
      width: buffer.readUInt32BE(16),
      height: buffer.readUInt32BE(20),
    };
  }
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { mime: "image/jpeg", ext: ".jpg" };
  }
  if (buffer.subarray(0, 4).toString("ascii") === "RIFF" && buffer.subarray(8, 12).toString("ascii") === "WEBP") {
    return { mime: "image/webp", ext: ".webp" };
  }
  if (buffer.subarray(0, 6).toString("ascii").startsWith("GIF8")) {
    return { mime: "image/gif", ext: ".gif" };
  }
  if (buffer.subarray(4, 8).toString("ascii") === "ftyp") {
    const brand = buffer.subarray(8, 12).toString("ascii");
    if (brand === "avif" || brand === "avis") return { mime: "image/avif", ext: ".avif" };
  }
  return null;
}

function readResultPayload(req, bodyBuffer) {
  const contentType = String(req.headers["content-type"] || "").toLowerCase();
  if (contentType.includes("application/json")) {
    let body;
    try { body = JSON.parse(bodyBuffer.toString("utf8") || "{}"); }
    catch (_) { throw new Error("结果 JSON 格式不对"); }
    const match = String(body.base64 || "").match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=\r\n]+)$/);
    if (!match) throw new Error("base64 格式不对");
    return {
      jobId: body.jobId,
      bytes: Buffer.from(match[2], "base64"),
      mimeHint: match[1],
    };
  }
  return {
    jobId: req.headers["x-job-id"],
    bytes: bodyBuffer,
    mimeHint: String(req.headers["x-image-mime"] || contentType || "").split(";")[0],
  };
}

function recoverLatestResultFromDisk() {
  if (latestJob) return;
  const candidates = fs.readdirSync(RESULT_DIR)
    .map((name) => {
      const match = name.match(/^result_(.+)_(\d{13})\.(?:png|jpg|jpeg|webp|gif|avif)$/i);
      if (!match) return null;
      const filePath = path.join(RESULT_DIR, name);
      try {
        const stat = fs.statSync(filePath);
        return { name, id: match[1], fileTime: Number(match[2]), mtimeMs: stat.mtimeMs, size: stat.size };
      } catch (_) {
        return null;
      }
    })
    .filter(Boolean)
    .sort((a, b) => (b.fileTime - a.fileTime) || (b.mtimeMs - a.mtimeMs));

  for (const item of candidates) {
    try {
      const bytes = fs.readFileSync(path.join(RESULT_DIR, item.name));
      const detected = detectImage(bytes);
      if (!detected) continue;
      const stamp = new Date(item.mtimeMs).toISOString();
      const job = {
        id: item.id,
        status: "result_ready",
        createdAt: stamp,
        updatedAt: stamp,
        message: `已从磁盘恢复最近成图${detected.width ? ` ${detected.width}×${detected.height}` : ""} (${(item.size / 1024).toFixed(0)} KB)`,
        prompt: "",
        autoSubmit: true,
        images: [],
        result: {
          file: item.name,
          mime: detected.mime,
          size: item.size,
          width: detected.width || null,
          height: detected.height || null,
          createdAt: stamp,
        },
      };
      latestJob = job;
      jobs.set(job.id, job);
      console.log("[recover] 已恢复最近磁盘结果:", job.id, item.name);
      return;
    } catch (err) {
      console.warn("[recover] 跳过无法读取的结果:", item.name, err.message);
    }
  }
}

recoverLatestResultFromDisk();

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
    return res.end(JSON.stringify({ job: publicJob(latestJob) }));
  }

  if (req.method === "GET" && urlPath.startsWith("/job/")) {
    const id = decodeURIComponent(urlPath.slice("/job/".length));
    const job = jobs.get(id);
    res.writeHead(job ? 200 : 404, { "Content-Type": "application/json; charset=utf-8" });
    return res.end(JSON.stringify(job ? { ok: true, job: publicJob(job) } : { ok: false, error: "job not found" }));
  }

  if (req.method === "GET" && urlPath.startsWith("/result/")) {
    const id = decodeURIComponent(urlPath.slice("/result/".length));
    const job = jobs.get(id);
    if (!job || !job.result) {
      res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
      return res.end(JSON.stringify({ ok: false, error: "result not ready" }));
    }
    const outPath = path.join(RESULT_DIR, path.basename(job.result.file));
    if (!fs.existsSync(outPath)) {
      res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
      return res.end(JSON.stringify({ ok: false, error: "result file missing" }));
    }
    res.writeHead(200, {
      "Content-Type": job.result.mime || "application/octet-stream",
      "Content-Length": fs.statSync(outPath).size,
      "Cache-Control": "no-store",
    });
    return fs.createReadStream(outPath).pipe(res);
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
        const status = body.status || (body.ok === false ? "error" : "filled");
        setJobState(job, status, {
          message: body.message || (body.ok === false ? "扩展处理失败" : "已填入页面"),
          error: body.error || null,
          detail: body.detail || undefined,
        });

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

  if (req.method === "POST" && urlPath === "/progress") {
    try {
      const body = await readJsonBody(req);
      const job = body.id ? jobs.get(body.id) : null;
      if (!job) {
        res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
        return res.end(JSON.stringify({ ok: false, error: "job not found" }));
      }
      const allowed = new Set(["waiting_result", "result_ready", "error", "timeout"]);
      if (!allowed.has(body.status)) throw new Error("未知状态: " + body.status);
      setJobState(job, body.status, {
        message: body.message || undefined,
        error: body.error || null,
        detail: body.detail || job.detail,
      });
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      return res.end(JSON.stringify({ ok: true }));
    } catch (err) {
      res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
      return res.end(JSON.stringify({ ok: false, error: err.message }));
    }
  }

  if (req.method === "POST" && urlPath === "/result") {
    try {
      const raw = await readRawBody(req);
      const payload = readResultPayload(req, raw);
      const jobId = String(payload.jobId || "").replace(/[^a-zA-Z0-9_-]/g, "");
      if (!jobId) throw new Error("缺少 jobId");
      const job = jobs.get(jobId);
      if (!job) {
        res.writeHead(404, { "Content-Type": "application/json; charset=utf-8" });
        return res.end(JSON.stringify({ ok: false, error: "job not found" }));
      }
      if (job.result) {
        res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
        return res.end(JSON.stringify({ ok: true, ...job.result }));
      }
      const detected = detectImage(payload.bytes);
      if (!detected) {
        throw new Error(`不是有效的图片字节 (${payload.mimeHint || "unknown"}, ${payload.bytes.length} bytes)`);
      }
      const fileName = `result_${jobId}_${Date.now()}${detected.ext}`;
      const outPath = path.join(RESULT_DIR, fileName);
      fs.writeFileSync(outPath, payload.bytes);
      job.result = {
        file: fileName,
        mime: detected.mime,
        size: payload.bytes.length,
        width: detected.width || null,
        height: detected.height || null,
        createdAt: new Date().toISOString(),
      };
      setJobState(job, "result_ready", {
        message: `已取回图片${detected.width ? ` ${detected.width}×${detected.height}` : ""} (${(payload.bytes.length / 1024).toFixed(0)} KB)`,
        error: null,
      });
      res.writeHead(200, { "Content-Type": "application/json; charset=utf-8" });
      return res.end(JSON.stringify({ ok: true, ...job.result }));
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
        jobId: meta.jobId || meta.id || "",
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
