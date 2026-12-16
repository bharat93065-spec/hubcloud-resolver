#!/usr/bin/env node
/**
 * Self-Hosted 4K / 1080p HLS Ingest & R2 Uploader for 4movie.in
 *
 * Usage:
 *   node ingest.js <tmdbId> [--quality=4k|1080p|both] [--source=movy|hubcloud|auto]
 *   node ingest.js --trending [--limit=20] [--quality=both] [--source=movy]
 *
 * Required .env variables:
 *   TMDB_API_KEY, R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET, R2_PUBLIC_URL
 * Optional:
 *   RESOLVER_BASE=http://127.0.0.1:3000
 */

const fs = require("fs");
const path = require("path");
const http = require("http");
const https = require("https");
const { spawn } = require("child_process");
const { S3Client, PutObjectCommand, GetObjectCommand, ListObjectsV2Command } = require("@aws-sdk/client-s3");
const movy = require("./movy");

// Load local .env if present
try {
  const envPath = path.join(__dirname, ".env");
  if (fs.existsSync(envPath)) {
    for (const rawLine of fs.readFileSync(envPath, "utf8").split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith("#")) continue;
      const eq = line.indexOf("=");
      if (eq > 0) {
        const key = line.slice(0, eq).trim();
        const val = line.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
        if (!process.env[key]) process.env[key] = val;
      }
    }
  }
} catch {}

let ffmpegPath = null;
try { ffmpegPath = require("ffmpeg-static"); } catch {}
if (!ffmpegPath) {
  try { ffmpegPath = require("@ffmpeg-installer/ffmpeg")?.path; } catch {}
}
if (!ffmpegPath) ffmpegPath = "ffmpeg";

const TMDB_API_KEY = process.env.TMDB_API_KEY || "1865f43a0549ca50d341dd9ab8b29f49";
const RESOLVER_BASE = (process.env.RESOLVER_BASE || "http://127.0.0.1:3000").replace(/\/+$/, "");
const R2_ACCOUNT_ID = process.env.R2_ACCOUNT_ID;
const R2_ACCESS_KEY_ID = process.env.R2_ACCESS_KEY_ID;
const R2_SECRET_ACCESS_KEY = process.env.R2_SECRET_ACCESS_KEY;
const R2_BUCKET = process.env.R2_BUCKET || "4movie-cdn";
const R2_PUBLIC_URL = (process.env.R2_PUBLIC_URL || "").replace(/\/+$/, "");

function parseArgs(argv) {
  const opts = { ids: [], trending: false, limit: 20, quality: "both", source: "movy", force: false, concurrency: 3 };
  for (const arg of argv.slice(2)) {
    if (arg === "--trending") opts.trending = true;
    else if (arg === "--force") opts.force = true;
    else if (arg.startsWith("--limit=")) opts.limit = Math.max(1, parseInt(arg.slice(8), 10) || 20);
    else if (arg.startsWith("--concurrency=")) opts.concurrency = Math.max(1, Math.min(12, parseInt(arg.slice(14), 10) || 3));
    else if (arg.startsWith("--quality=")) opts.quality = arg.slice(10).toLowerCase();
    else if (arg.startsWith("--source=")) opts.source = arg.slice(9).toLowerCase();
    else if (/^\d+$/.test(arg)) opts.ids.push(arg);
  }
  return opts;
}

function createR2Client() {
  const missing = [];
  if (!R2_ACCOUNT_ID) missing.push("R2_ACCOUNT_ID");
  if (!R2_ACCESS_KEY_ID) missing.push("R2_ACCESS_KEY_ID");
  if (!R2_SECRET_ACCESS_KEY) missing.push("R2_SECRET_ACCESS_KEY");
  if (!R2_PUBLIC_URL) missing.push("R2_PUBLIC_URL");
  if (missing.length) {
    throw new Error(`Missing required .env config: ${missing.join(", ")}`);
  }
  return new S3Client({
    region: "auto",
    endpoint: `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
    credentials: {
      accessKeyId: R2_ACCESS_KEY_ID,
      secretAccessKey: R2_SECRET_ACCESS_KEY,
    },
  });
}

function downloadFile(urlStr, destPath, redirects = 5) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlStr);
    const mod = parsed.protocol === "https:" ? https : http;
    const req = mod.get(
      urlStr,
      { headers: { "User-Agent": "Mozilla/5.0" }, highWaterMark: 2 * 1024 * 1024 },
      (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects > 0) {
          res.resume();
          return downloadFile(new URL(res.headers.location, urlStr).href, destPath, redirects - 1).then(resolve, reject);
        }
        if (res.statusCode < 200 || res.statusCode >= 400) {
          res.resume();
          return reject(new Error(`Download HTTP ${res.statusCode}`));
        }
        const total = Number(res.headers["content-length"] || 0);
        let received = 0;
        let lastLog = Date.now();
        const file = fs.createWriteStream(destPath);
        res.on("data", (chunk) => {
          received += chunk.length;
          if (Date.now() - lastLog > 5000) {
            lastLog = Date.now();
            const mb = (received / 1048576).toFixed(1);
            const pct = total ? ` (${((received / total) * 100).toFixed(1)}%)` : "";
            process.stdout.write(`  Downloaded ${mb} MB${pct}\r`);
          }
        });
        res.pipe(file);
        file.on("finish", () => {
          file.close(() => {
            console.log(`  Download complete: ${(received / 1048576).toFixed(1)} MB`);
            resolve(received);
          });
        });
        file.on("error", reject);
      }
    );
    req.on("error", reject);
  });
}

function packageHls(inputPath, outDir, isHevc, inputHeaders) {
  fs.mkdirSync(outDir, { recursive: true });
  const headerLines = inputHeaders
    ? Object.entries(inputHeaders).map(([k, v]) => `${k}: ${v}`).join("\r\n") + "\r\n"
    : "";
  const isRemote = /^https?:\/\//i.test(inputPath);
  return new Promise((resolve, reject) => {
    const args = [
      "-hide_banner",
      "-loglevel", "warning",
      "-y",
      ...(isRemote && headerLines ? ["-headers", headerLines] : []),
      ...(isRemote ? ["-reconnect", "1", "-reconnect_streamed", "1", "-reconnect_delay_max", "5"] : []),
      "-i", inputPath,
      "-map", "0:v:0",
      "-map", "0:a:0",
      "-sn",
      "-dn",
      "-c:v", "copy",
      ...(isHevc ? ["-tag:v", "hvc1"] : []),
      "-c:a", "aac",
      "-b:a", "128k",
      "-ac", "2",
      "-f", "hls",
      "-hls_time", "4",
      "-hls_playlist_type", "vod",
      "-hls_segment_type", "fmp4",
      "-hls_fmp4_init_filename", "init.mp4",
      "-hls_segment_filename", path.join(outDir, "seg_%05d.m4s"),
      "-master_pl_name", "master.m3u8",
      path.join(outDir, "index.m3u8"),
    ];
    const proc = spawn(ffmpegPath, args, { stdio: "inherit" });
    proc.on("error", reject);
    proc.on("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`ffmpeg exited with code ${code}`));
    });
  });
}

function getMimeType(filename) {
  if (filename.endsWith(".m3u8")) return "application/vnd.apple.mpegurl";
  if (filename.endsWith(".m4s")) return "video/iso.segment";
  if (filename.endsWith(".mp4")) return "video/mp4";
  if (filename.endsWith(".json")) return "application/json";
  return "application/octet-stream";
}

async function uploadDirectory(s3, localDir, r2Prefix) {
  const files = fs.readdirSync(localDir);
  let idx = 0;
  const concurrency = 6;
  const workers = Array.from({ length: concurrency }, async () => {
    while (idx < files.length) {
      const f = files[idx++];
      const fullPath = path.join(localDir, f);
      const key = `${r2Prefix}/${f}`;
      const isPlaylist = f.endsWith(".m3u8");
      await s3.send(
        new PutObjectCommand({
          Bucket: R2_BUCKET,
          Key: key,
          Body: fs.createReadStream(fullPath),
          ContentType: getMimeType(f),
          CacheControl: isPlaylist
            ? "public, max-age=300"
            : "public, max-age=31536000, immutable",
        })
      );
    }
  });
  await Promise.all(workers);
  console.log(`  Uploaded ${files.length} HLS files to r2://${R2_BUCKET}/${r2Prefix}/`);
}

async function loadCatalog(s3) {
  try {
    const res = await s3.send(new GetObjectCommand({ Bucket: R2_BUCKET, Key: "catalog.json" }));
    const text = await res.Body.transformToString();
    return JSON.parse(text);
  } catch {
    return {};
  }
}

async function saveCatalog(s3, catalog) {
  await s3.send(
    new PutObjectCommand({
      Bucket: R2_BUCKET,
      Key: "catalog.json",
      Body: JSON.stringify(catalog, null, 2),
      ContentType: "application/json",
      CacheControl: "public, max-age=60",
    })
  );
}

function pickMovyStream(streams, targetQuality) {
  const rank = (s) => {
    const tag = String(s.audio?.tag || "").toUpperCase();
    const audioScore = tag === "ENG" || tag === "MULTI" ? 2 : 0;
    const directHlsScore = s.format === "hls" && !s.isAdaptive ? 2 : s.format === "hls" ? 1 : 0;
    return audioScore * 10 + directHlsScore;
  };
  const matches = streams.filter((s) => {
    const q = String(s.quality || "").toLowerCase();
    if (targetQuality === "4k") return q.includes("2160") || q.includes("4k");
    if (targetQuality === "1080p") return q.includes("1080");
    return false;
  });
  if (!matches.length && targetQuality === "1080p") {
    const fallback = streams.filter((s) => /auto|720/i.test(String(s.quality || "")));
    fallback.sort((a, b) => rank(b) - rank(a));
    return fallback[0] || null;
  }
  matches.sort((a, b) => rank(b) - rank(a));
  return matches[0] || null;
}

async function fetchDohWithRetry(url, headers, retries = 6) {
  let lastErr;
  for (let i = 0; i < retries; i++) {
    try {
      const res = await movy.dohFetch(url, { headers: headers || {} }, 25000);
      const ct = String(res.headers.get("content-type") || "").toLowerCase();
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      if (ct.includes("text/html")) throw new Error("Unexpected text/html response");
      return await res.buffer();
    } catch (err) {
      lastErr = err;
      if (i < retries - 1) await new Promise((r) => setTimeout(r, 1500 * (i + 1)));
    }
  }
  throw lastErr;
}

async function listExistingR2Keys(s3, prefix) {
  const existing = new Set();
  let token;
  do {
    const res = await s3.send(new ListObjectsV2Command({
      Bucket: R2_BUCKET,
      Prefix: `${prefix}/`,
      ContinuationToken: token,
    }));
    for (const obj of res.Contents || []) {
      if (obj.Key && obj.Size > 0) existing.add(obj.Key);
    }
    token = res.IsTruncated ? res.NextContinuationToken : undefined;
  } while (token);
  return existing;
}

function startLocalDohRelay(headers) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(async (req, res) => {
      try {
        const u = new URL(req.url, "http://127.0.0.1");
        const target = u.searchParams.get("u");
        if (!target) { res.writeHead(400); return res.end(); }
        const buf = await fetchDohWithRetry(target, headers, 3);
        const isPl = target.includes(".m3u8");
        if (isPl) {
          const base = `http://127.0.0.1:${server.address().port}/?u=`;
          const rewritten = buf.toString("utf8").split(/\r?\n/).map((line) => {
            const t = line.trim();
            if (!t) return line;
            if (t.startsWith("#")) {
              return line.replace(/URI="([^"]+)"/g, (_, uri) => `URI="${base}${encodeURIComponent(new URL(uri, target).toString())}"`);
            }
            return `${base}${encodeURIComponent(new URL(t, target).toString())}`;
          }).join("\n");
          res.writeHead(200, { "Content-Type": "application/vnd.apple.mpegurl" });
          return res.end(rewritten);
        }
        res.writeHead(200, { "Content-Type": "application/octet-stream", "Content-Length": buf.length });
        res.end(buf);
      } catch (err) {
        res.writeHead(502);
        res.end(err.message || "relay error");
      }
    });
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => resolve({ server, baseUrl: `http://127.0.0.1:${server.address().port}` }));
  });
}

async function tryMirrorFmp4HlsToR2(s3, item, r2Prefix, concurrency = 3) {
  let plUrl = item.rawUrl;
  let plText = (await fetchDohWithRetry(plUrl, item.headers)).toString("utf8");
  if (!plText.includes("#EXTM3U")) throw new Error("Invalid m3u8 playlist");

  if (plText.includes("#EXT-X-STREAM-INF")) {
    const lines = plText.split(/\r?\n/);
    let bestUrl = null;
    let bestBw = -1;
    for (let i = 0; i < lines.length; i++) {
      const m = lines[i].match(/BANDWIDTH=(\d+)/);
      if (m && lines[i + 1] && !lines[i + 1].trim().startsWith("#")) {
        const bw = Number(m[1]);
        if (bw > bestBw) {
          bestBw = bw;
          bestUrl = new URL(lines[i + 1].trim(), plUrl).toString();
        }
      }
    }
    if (!bestUrl) return false;
    plUrl = bestUrl;
    plText = (await fetchDohWithRetry(plUrl, item.headers)).toString("utf8");
  }

  if (!plText.includes("#EXT-X-MAP")) return false;

  const lines = plText.split(/\r?\n/);
  const mapLineIdx = lines.findIndex((l) => l.startsWith("#EXT-X-MAP:"));
  const mapMatch = mapLineIdx >= 0 ? lines[mapLineIdx].match(/URI="([^"]+)"/) : null;
  if (!mapMatch) return false;

  const initUrl = new URL(mapMatch[1], plUrl).toString();
  const segments = [];
  const outLines = [];

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const trimmed = raw.trim();
    if (!trimmed) { outLines.push(raw); continue; }
    if (i === mapLineIdx) {
      outLines.push(raw.replace(/URI="[^"]+"/, 'URI="init.mp4"'));
    } else if (trimmed.startsWith("#")) {
      outLines.push(raw);
    } else {
      const segName = `seg_${String(segments.length + 1).padStart(5, "0")}.m4s`;
      segments.push({ url: new URL(trimmed, plUrl).toString(), name: segName });
      outLines.push(segName);
    }
  }

  if (!segments.length) return false;

  console.log(`  [${item.qKey}] Direct fMP4 HLS mirror (${segments.length} segments) -> r2://${R2_BUCKET}/${r2Prefix}/`);
  const existingKeys = await listExistingR2Keys(s3, r2Prefix);
  const initKey = `${r2Prefix}/init.mp4`;
  let totalBytes = 0;
  if (!existingKeys.has(initKey)) {
    const initBuf = await fetchDohWithRetry(initUrl, item.headers);
    totalBytes += initBuf.length;
    await s3.send(new PutObjectCommand({
      Bucket: R2_BUCKET,
      Key: initKey,
      Body: initBuf,
      ContentType: "video/mp4",
      CacheControl: "public, max-age=31536000, immutable",
    }));
  }

  let idx = 0;
  let uploaded = 0;
  let skipped = 0;
  const workerCount = Math.max(1, Number(concurrency) || 3);
  const startMs = Date.now();

  const workers = Array.from({ length: workerCount }, async () => {
    while (idx < segments.length) {
      const seg = segments[idx++];
      const key = `${r2Prefix}/${seg.name}`;
      if (existingKeys.has(key)) {
        skipped++;
        uploaded++;
        continue;
      }
      const buf = await fetchDohWithRetry(seg.url, item.headers);
      await s3.send(new PutObjectCommand({
        Bucket: R2_BUCKET,
        Key: key,
        Body: buf,
        ContentType: "video/iso.segment",
        CacheControl: "public, max-age=31536000, immutable",
      }));
      totalBytes += buf.length;
      uploaded++;
      if (uploaded % 25 === 0 || uploaded === segments.length) {
        const mb = (totalBytes / 1048576).toFixed(1);
        const pct = ((uploaded / segments.length) * 100).toFixed(1);
        const elapsedSec = Math.max(1, (Date.now() - startMs) / 1000);
        const rate = (totalBytes / 1048576 / elapsedSec).toFixed(2);
        console.log(`  [${item.qKey}] ${uploaded}/${segments.length} segments (${pct}%, skipped=${skipped}) - ${mb} MB @ ${rate} MB/s`);
      }
    }
  });
  await Promise.all(workers);

  const is4k = item.qKey === "4k";
  const masterM3u8 = [
    "#EXTM3U",
    "#EXT-X-VERSION:6",
    `#EXT-X-STREAM-INF:BANDWIDTH=${is4k ? 12000000 : 4500000},RESOLUTION=${is4k ? "3840x2160" : "1920x1080"}`,
    "index.m3u8",
    "",
  ].join("\n");

  await s3.send(new PutObjectCommand({
    Bucket: R2_BUCKET,
    Key: `${r2Prefix}/index.m3u8`,
    Body: outLines.join("\n"),
    ContentType: "application/vnd.apple.mpegurl",
    CacheControl: "public, max-age=300",
  }));
  await s3.send(new PutObjectCommand({
    Bucket: R2_BUCKET,
    Key: `${r2Prefix}/master.m3u8`,
    Body: masterM3u8,
    ContentType: "application/vnd.apple.mpegurl",
    CacheControl: "public, max-age=300",
  }));
  console.log(`  [${item.qKey}] Completed direct R2 upload (${(totalBytes / 1048576).toFixed(1)} MB)`);
  return true;
}

async function resolveStreamsForMovie(tmdbId, title, year, qualityMode, sourceMode) {
  const wanted = [];
  if (sourceMode === "movy" || sourceMode === "auto") {
    const movyStreams = await movy.getStreams(String(tmdbId), "movie", null, null, { title, year });
    console.log(`  [movy] Found ${movyStreams.length} healthy streams`);
    const s4k = pickMovyStream(movyStreams, "4k");
    const s1080 = pickMovyStream(movyStreams, "1080p");
    if ((qualityMode === "both" || qualityMode === "4k") && s4k?.url) {
      wanted.push({
        qKey: "4k",
        rawUrl: s4k.url,
        headers: s4k.headers,
        isHls: s4k.format === "hls",
        isHevc: /hevc|265/i.test(`${s4k.codec || ""} ${s4k.name || ""}`),
        label: s4k.name,
      });
    }
    if ((qualityMode === "both" || qualityMode === "1080p") && s1080?.url) {
      wanted.push({
        qKey: "1080p",
        rawUrl: s1080.url,
        headers: s1080.headers,
        isHls: s1080.format === "hls",
        isHevc: /hevc|265/i.test(`${s1080.codec || ""} ${s1080.name || ""}`),
        label: s1080.name,
      });
    }
  }

  if ((!wanted.length && sourceMode === "auto") || sourceMode === "hubcloud") {
    const q = new URLSearchParams({ title, ...(year ? { year } : {}), type: "movie" });
    const res = await fetch(`${RESOLVER_BASE}/resolve?${q.toString()}`, { signal: AbortSignal.timeout(30000) });
    const data = await res.json();
    if (data.ok && Array.isArray(data.streams)) {
      const stream4k = data.streams.find((s) => s.quality === "4K" || s.id === "hubcloud-4k");
      const stream1080 = data.streams.find((s) => s.quality === "1080p" || s.id === "hubcloud-1080p");
      if ((qualityMode === "both" || qualityMode === "4k") && stream4k?.rawUrl && !wanted.some((w) => w.qKey === "4k")) {
        wanted.push({ qKey: "4k", rawUrl: stream4k.rawUrl, isHls: false, isHevc: true, label: "HubCloud 4K" });
      }
      if ((qualityMode === "both" || qualityMode === "1080p") && stream1080?.rawUrl && !wanted.some((w) => w.qKey === "1080p")) {
        wanted.push({
          qKey: "1080p",
          rawUrl: stream1080.rawUrl,
          isHls: false,
          isHevc: /hevc|x265|10bit/i.test(stream1080.rawUrl),
          label: "HubCloud 1080p",
        });
      }
    }
  }
  return wanted;
}

async function ingestMovie(s3, tmdbId, qualityMode, sourceMode, force = false, concurrency = 3) {
  const existingCatalog = await loadCatalog(s3);
  const existingEntry = existingCatalog[String(tmdbId)];
  const need4k = (qualityMode === "both" || qualityMode === "4k") && (force || !existingEntry?.streams?.["4k"]);
  const need1080 = (qualityMode === "both" || qualityMode === "1080p") && (force || !existingEntry?.streams?.["1080p"]);
  if (!need4k && !need1080) {
    console.log(`\n=== Skipping [${tmdbId}] ${existingEntry?.title || ""} (already in R2 catalog) ===`);
    return;
  }

  const tmdbRes = await fetch(`https://api.themoviedb.org/3/movie/${tmdbId}?api_key=${encodeURIComponent(TMDB_API_KEY)}`);
  if (!tmdbRes.ok) throw new Error(`TMDB lookup failed for ${tmdbId}: ${tmdbRes.status}`);
  const movie = await tmdbRes.json();
  const title = movie.title || movie.original_title;
  const year = String(movie.release_date || "").slice(0, 4);
  console.log(`\n=== Ingesting [${tmdbId}] ${title} (${year}) [source=${sourceMode}] ===`);

  const targetQuality = need4k && need1080 ? "both" : need4k ? "4k" : "1080p";
  const wanted = await resolveStreamsForMovie(tmdbId, title, year, targetQuality, sourceMode);
  if (!wanted.length) {
    console.warn(`  Skipping ${tmdbId}: no streams found for quality="${targetQuality}".`);
    return;
  }

  const workDir = path.join("/tmp/4movie-ingest", String(tmdbId));
  fs.mkdirSync(workDir, { recursive: true });

  const catalog = await loadCatalog(s3);
  const entry = catalog[String(tmdbId)] || { title, year, streams: {} };

  try {
    for (const item of wanted) {
      const r2Prefix = `movies/${tmdbId}/${item.qKey}`;
      console.log(`  [${item.qKey}] Source: ${item.label || item.rawUrl.slice(0, 80)}`);
      if (item.isHls) {
        const mirrored = await tryMirrorFmp4HlsToR2(s3, item, r2Prefix, concurrency);
        if (!mirrored) {
          const hlsDir = path.join(workDir, `hls_${item.qKey}`);
          console.log(`  [${item.qKey}] Packaging HLS via local DoH relay + ffmpeg...`);
          const relay = await startLocalDohRelay(item.headers);
          try {
            await packageHls(`${relay.baseUrl}/?u=${encodeURIComponent(item.rawUrl)}`, hlsDir, item.isHevc);
          } finally {
            relay.server.close();
          }
          await uploadDirectory(s3, hlsDir, r2Prefix);
        }
      } else {
        const hlsDir = path.join(workDir, `hls_${item.qKey}`);
        const srcPath = path.join(workDir, `source_${item.qKey}.mkv`);
        console.log(`  [${item.qKey}] Downloading source...`);
        await downloadFile(item.rawUrl, srcPath);
        console.log(`  [${item.qKey}] Packaging HLS fMP4 segments...`);
        await packageHls(srcPath, hlsDir, item.isHevc);
        try { fs.unlinkSync(srcPath); } catch {}
        await uploadDirectory(s3, hlsDir, r2Prefix);
      }
      entry.streams[item.qKey] = `${R2_PUBLIC_URL}/${r2Prefix}/master.m3u8`;
      entry.updatedAt = new Date().toISOString();
      catalog[String(tmdbId)] = entry;
      await saveCatalog(s3, catalog);
      console.log(`  Catalog updated (${item.qKey}): ${entry.streams[item.qKey]}`);
    }
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

async function main() {
  const opts = parseArgs(process.argv);
  const s3 = createR2Client();

  let ids = [...opts.ids];
  if (opts.trending) {
    for (let page = 1; ids.length < opts.limit && page <= 15; page++) {
      const tr = await fetch(`https://api.themoviedb.org/3/trending/movie/week?api_key=${encodeURIComponent(TMDB_API_KEY)}&page=${page}`);
      const trData = await tr.json();
      const pageIds = (trData.results || []).map((m) => String(m.id));
      if (!pageIds.length) break;
      ids.push(...pageIds);
    }
    ids = ids.slice(0, opts.limit);
  }
  ids = [...new Set(ids)];

  if (!ids.length) {
    console.log("Usage: node ingest.js <tmdbId> [--quality=4k|1080p|both] [--force]  OR  node ingest.js --trending [--limit=20]");
    process.exit(1);
  }

  for (const id of ids) {
    try {
      await ingestMovie(s3, id, opts.quality, opts.source, opts.force, opts.concurrency);
    } catch (err) {
      console.error(`  Failed ingest for ${id}:`, err.message);
    }
  }
}

main().catch((err) => {
  console.error("Fatal ingest error:", err);
  process.exit(1);
});
