/**
 * UploadVid – FFmpeg process server (Render)
 * POST /process  multipart: video + edit (JSON)
 * צריבה נכונה + קובץ קטן יותר (CRF גבוה יותר, limit bitrate)
 */
const express = require("express");
const cors = require("cors");
const multer = require("multer");
const fs = require("fs");
const path = require("path");
const os = require("os");
const { spawn } = require("child_process");

const app = express();
const PORT = process.env.PORT || 10000;
const MAX_MB = Number(process.env.MAX_UPLOAD_MB || 200);
const FFMPEG_TIMEOUT_MS = Number(process.env.FFMPEG_TIMEOUT_MS || 7 * 60 * 1000);

app.use(cors({ origin: true }));
app.get("/", (_req, res) => res.type("text").send("UploadVid FFmpeg server OK"));
app.get("/health", (_req, res) => res.json({ ok: true, ffmpeg: true, maxMb: MAX_MB, version: 2 }));

const upload = multer({
  dest: path.join(os.tmpdir(), "uploadvid-in"),
  limits: { fileSize: MAX_MB * 1024 * 1024 }
});

function ensureDir(p) {
  try { fs.mkdirSync(p, { recursive: true }); } catch (e) {}
}
ensureDir(path.join(os.tmpdir(), "uploadvid-in"));
ensureDir(path.join(os.tmpdir(), "uploadvid-out"));

function safeUnlink(p) {
  try { if (p && fs.existsSync(p)) fs.unlinkSync(p); } catch (e) {}
}

function escapeDrawtext(s) {
  return String(s || "")
    .replace(/\\/g, "\\\\")
    .replace(/:/g, "\\:")
    .replace(/'/g, "\\'")
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "");
}

function itemText(it) {
  if (!it) return "";
  return String(it.t != null ? it.t : (it.text != null ? it.text : (it.content || ""))).trim();
}

function buildFilter(edit) {
  // מקסימום 1080 רוחב, בלי pad שחור
  const scale = "scale='min(1080,iw)':'-2'";
  const parts = [scale];

  const items = (edit && Array.isArray(edit.items)) ? edit.items : [];
  const font = "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf";

  items.slice(0, 12).forEach((it) => {
    const text = escapeDrawtext(itemText(it));
    if (!text) return;

    // x,y באחוזים 0–100 מהעורך (מרכז הטקסט)
    let xExpr, yExpr;
    const xv = Number(it.x);
    const yv = Number(it.y);
    if (!isNaN(xv) && xv >= 0 && xv <= 100) xExpr = `(w*${xv}/100)-(text_w/2)`;
    else if (!isNaN(xv) && xv >= 0 && xv <= 1) xExpr = `(w*${xv})-(text_w/2)`;
    else xExpr = "(w-text_w)/2";

    if (!isNaN(yv) && yv >= 0 && yv <= 100) yExpr = `(h*${yv}/100)-(text_h/2)`;
    else if (!isNaN(yv) && yv >= 0 && yv <= 1) yExpr = `(h*${yv})-(text_h/2)`;
    else yExpr = "(h*0.5)-(text_h/2)";

    // s בעורך ~9–22 cqw → פיקסלים
    let size = Number(it.s || it.size || it.fontSize || 18) || 18;
    if (size <= 40) size = Math.round(size * 6);
    size = Math.max(24, Math.min(110, size));

    let color = String(it.c || it.color || edit.textColor || "white");
    color = color.replace(/[^#a-zA-Z0-9(),.%]/g, "") || "white";

    // בלי box שחור – רק צל קל לקריאות
    parts.push(
      `drawtext=fontfile=${font}:text='${text}':fontsize=${size}:fontcolor=${color}:x=${xExpr}:y=${yExpr}:shadowcolor=black@0.7:shadowx=2:shadowy=2`
    );
  });

  return parts.join(",");
}

function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    const p = spawn("ffmpeg", args, { stdio: ["ignore", "pipe", "pipe"] });
    const killTimer = setTimeout(() => {
      try { p.kill("SIGKILL"); } catch (_) {}
      reject(new Error("ffmpeg timeout"));
    }, FFMPEG_TIMEOUT_MS);
    p.on("error", (e) => { clearTimeout(killTimer); reject(e); });
    let err = "";
    p.stderr.on("data", (d) => { err += d.toString(); });
    p.on("error", reject);
    p.on("close", (code) => {
      clearTimeout(killTimer);
      if (code === 0) resolve();
      else reject(new Error(err.slice(-2000) || ("ffmpeg exit " + code)));
    });
  });
}

app.post("/process", upload.single("video"), async (req, res) => {
  const inFile = req.file && req.file.path;
  if (!inFile) return res.status(400).json({ error: "missing video file field 'video'" });

  let edit = {};
  try {
    if (req.body && req.body.edit) {
      edit = typeof req.body.edit === "string" ? JSON.parse(req.body.edit) : req.body.edit;
    }
  } catch (e) {
    edit = {};
  }

  const outFile = path.join(os.tmpdir(), "uploadvid-out", `out_${Date.now()}.mp4`);
  const vf = buildFilter(edit);

  // CRF 28 + maxrate → קובץ קטן יותר מ-ultrafast+crf23 (שניפח ל-45MB)
  const args = [
    "-y",
    "-i", inFile,
    "-vf", vf,
    "-c:v", "libx264",
    "-preset", "veryfast",
    "-crf", "23",
    "-maxrate", "4500k",
    "-bufsize", "9000k",
    "-pix_fmt", "yuv420p",
    "-c:a", "aac",
    "-b:a", "128k",
    "-movflags", "+faststart",
    outFile
  ];

  try {
    await runFfmpeg(args);
    res.setHeader("Content-Type", "video/mp4");
    res.setHeader("Content-Disposition", 'attachment; filename="processed.mp4"');
    const stream = fs.createReadStream(outFile);
    stream.pipe(res);
    stream.on("close", () => { safeUnlink(inFile); safeUnlink(outFile); });
    stream.on("error", () => { safeUnlink(inFile); safeUnlink(outFile); });
  } catch (e) {
    console.error(e);
    safeUnlink(inFile);
    safeUnlink(outFile);
    res.status(500).json({ error: "ffmpeg_failed", message: String(e.message || e).slice(0, 500) });
  }
});

app.listen(PORT, () => console.log("UploadVid FFmpeg server on :" + PORT));
