/**
 * UploadVid – FFmpeg process server (Render)
 * POST /process  multipart: video (file) + edit (JSON string)
 * Returns: video/mp4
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
const MAX_MB = Number(process.env.MAX_UPLOAD_MB || 120);

app.use(cors({ origin: true }));
app.get("/", (_req, res) => {
  res.type("text").send("UploadVid FFmpeg server OK");
});
app.get("/health", (_req, res) => {
  res.json({ ok: true, ffmpeg: true });
});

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
    .replace(/\n/g, " ")
    .replace(/\r/g, " ");
}

function buildFilter(edit) {
  // רק הקטנה אם גדול מ-1080p – בלי pad (בלי פסים שחורים), שומר יחס תמונה
  const scale = "scale='if(gt(iw,1080),1080,iw)':'if(gt(ih,1920),1920,ih)':force_original_aspect_ratio=decrease";
  const parts = [scale];

  const items = (edit && Array.isArray(edit.items)) ? edit.items : [];
  const font = "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf";

  items.slice(0, 12).forEach((it, i) => {
    if (!it || it.type && it.type !== "text") {
      // allow plain text items without type
      if (!it || (it.text == null && it.content == null)) return;
    }
    const text = escapeDrawtext(it.text != null ? it.text : (it.content || ""));
    if (!text.trim()) return;
    // positions: x/y as 0..1 fractions or pixels
    let x = it.x;
    let y = it.y;
    if (typeof x === "number" && x >= 0 && x <= 1) x = `(w*${x})`;
    else if (typeof x !== "number") x = "(w-text_w)/2";
    if (typeof y === "number" && y >= 0 && y <= 1) y = `(h*${y})`;
    else if (typeof y !== "number") y = `(h*0.75)`;
    const size = Math.max(16, Math.min(96, Number(it.size || it.fontSize || edit.textSize || 36) || 36));
    const color = String(it.color || edit.textColor || "white").replace(/[^#a-zA-Z0-9(),.%]/g, "") || "white";
    parts.push(
      `drawtext=fontfile=${font}:text='${text}':fontsize=${size}:fontcolor=${color}:x=${x}:y=${y}:box=1:boxcolor=black@0.25:boxborderw=8`
    );
  });

  // simple global filter string from editor (optional brightness etc. skipped for stability)
  return parts.join(",");
}

function runFfmpeg(args) {
  return new Promise((resolve, reject) => {
    const p = spawn("ffmpeg", args, { stdio: ["ignore", "pipe", "pipe"] });
    let err = "";
    p.stderr.on("data", (d) => { err += d.toString(); });
    p.on("error", reject);
    p.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(err.slice(-2000) || ("ffmpeg exit " + code)));
    });
  });
}

app.post("/process", upload.single("video"), async (req, res) => {
  const inFile = req.file && req.file.path;
  if (!inFile) {
    return res.status(400).json({ error: "missing video file field 'video'" });
  }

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

  // H.264 MP4, 1080p-ish, good quality (~CRF 20)
  const args = [
    "-y",
    "-i", inFile,
    "-vf", vf,
    "-c:v", "libx264",
    "-preset", "ultrafast",
    "-threads", "0",
    "-crf", "23",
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
    stream.on("close", () => {
      safeUnlink(inFile);
      safeUnlink(outFile);
    });
    stream.on("error", () => {
      safeUnlink(inFile);
      safeUnlink(outFile);
    });
  } catch (e) {
    console.error(e);
    safeUnlink(inFile);
    safeUnlink(outFile);
    res.status(500).json({ error: "ffmpeg_failed", message: String(e.message || e).slice(0, 500) });
  }
});

app.listen(PORT, () => {
  console.log("UploadVid FFmpeg server on :" + PORT);
});
