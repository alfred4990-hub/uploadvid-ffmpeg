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

function itemText(it) {
  if (!it) return "";
  return String(it.t != null ? it.t : (it.text != null ? it.text : (it.content || ""))).trim();
}

function buildFilter(edit) {
  // שמירת יחס תמונה – הקטנה רק אם גדול מ-1080p, בלי pad שחור
  const scale = "scale='if(gt(iw,1080),1080,iw)':'if(gt(ih,1920),1920,ih)':force_original_aspect_ratio=decrease";
  const parts = [scale];

  const items = (edit && Array.isArray(edit.items)) ? edit.items : [];
  const font = "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf";

  items.slice(0, 12).forEach((it) => {
    const text = escapeDrawtext(itemText(it));
    if (!text) return;

    // העורך שומר x,y באחוזים 0–100
    let x = it.x;
    let y = it.y;
    if (typeof x === "number") {
      if (x >= 0 && x <= 1) x = `(w*${x}-text_w/2)`;
      else if (x > 1 && x <= 100) x = `(w*${x}/100-text_w/2)`;
      else x = `${Math.round(x)}`;
    } else x = "(w-text_w)/2";

    if (typeof y === "number") {
      if (y >= 0 && y <= 1) y = `(h*${y}-text_h/2)`;
      else if (y > 1 && y <= 100) y = `(h*${y}/100-text_h/2)`;
      else y = `${Math.round(y)}`;
    } else y = "(h*0.75)";

    // s בעורך הוא ~cqw (למשל 9–22) → המרה לגודל פיקסלים סביר
    let size = Number(it.size || it.fontSize || it.s || 36) || 36;
    if (size > 0 && size <= 40) size = Math.round(size * 5.5); // ~9cqw → ~50px
    size = Math.max(18, Math.min(120, size));

    let color = String(it.c || it.color || edit.textColor || "white");
    color = color.replace(/[^#a-zA-Z0-9(),.%]/g, "") || "white";

    parts.push(
      `drawtext=fontfile=${font}:text='${text}':fontsize=${size}:fontcolor=${color}:x=${x}:y=${y}:box=1:boxcolor=black@0.35:boxborderw=10`
    );
  });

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
