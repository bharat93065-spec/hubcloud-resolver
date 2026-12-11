const express = require("express");
const cors = require("cors");
const { spawn, spawnSync, execFile } = require("child_process");
const fs = require("fs");
const path = require("path");
const http = require("http");
const https = require("https");

// Load local .env if present (persists config reliably across PM2 restarts/reboots)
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
try {
  ffmpegPath = require("ffmpeg-static");
} catch {}
if (!ffmpegPath) {
  try {
    ffmpegPath = require("@ffmpeg-installer/ffmpeg")?.path;
  } catch {}
}
if (!ffmpegPath) {
  ffmpegPath = "ffmpeg";
}

const app = express();
app.set("trust proxy", 1);
app.use(cors());

const PORT = process.env.PORT || 3000;
const FALLBACK_FOURK_HOST = "https://4khdhub.one";
const DOMAINS_JSON_URL = "https://cdn.jsdelivr.net/gh/phisher98/TVVVV@main/domains.json";
const SOLVER_URL = process.env.BYPARR_URL || process.env.FLARESOLVERR_URL || "http://127.0.0.1:8191/v1";
let domainCache = { url: FALLBACK_FOURK_HOST, ts: 0 };
const clearanceCache = new Map(); // hostname -> { cookie, ua, ts }
const resolveCache = new Map(); // cacheKey -> { streams, ts }

async function getFourKHost() {
  if (Date.now() - domainCache.ts < 3600 * 1000) return domainCache.url;
  try {
    const r = await fetch(DOMAINS_JSON_URL, { signal: AbortSignal.timeout(3000) });
    if (r.ok) {
      const data = await r.json();
      if (data && data["4khdhub"]) {
        domainCache = { url: String(data["4khdhub"]).replace(/\/+$/, ""), ts: Date.now() };
      }
    }
  } catch {}
  return domainCache.url;
}
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
const FOURK_HEADERS = {
  "User-Agent": UA,
  "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9",
  "sec-ch-ua": '"Chromium";v="124", "Google Chrome";v="124"',
  "sec-ch-ua-mobile": "?0",
  "sec-ch-ua-platform": '"Windows"',
  "sec-fetch-dest": "document",
  "sec-fetch-mode": "navigate",
  "sec-fetch-site": "none",
  "sec-fetch-user": "?1",
  "upgrade-insecure-requests": "1",
};

function rot13(str) {
  return str.replace(/[a-zA-Z]/g, (c) =>
    String.fromCharCode((c <= "Z" ? 90 : 122) >= (c = c.charCodeAt(0) + 13) ? c : c - 26)
  );
}

function resolveRedirectUrl(html) {
  const m = html.match(/['"]o['"],\s*['"](.*?)['"]/);
  if (!m) return null;
  try {
    const raw = Buffer.from(m[1], "base64").toString("utf-8");
    const raw2 = Buffer.from(raw, "base64").toString("utf-8");
    const rotated = rot13(raw2);
    const decoded = Buffer.from(rotated, "base64").toString("utf-8");
    const json = JSON.parse(decoded);
    if (json.o) {
      return Buffer.from(json.o, "base64").toString("utf-8");
    }
  } catch {
    /* ignore decoding error */
  }
  return null;
}

const rawProxyUrl = process.env.PROTECTOR_PROXY || process.env.HTTPS_PROXY || "";
let proxyInitErr = null;
let proxyHost = null;
if (rawProxyUrl) {
  try {
    proxyHost = new URL(rawProxyUrl).host;
  } catch (e) {
    proxyInitErr = e.message;
  }
}

function curlViaProxy(url, headers = {}, timeoutMs = 8000) {
  return new Promise((resolve) => {
    const maxSec = Math.max(4, Math.ceil(timeoutMs / 1000));
    const args = [
      "-sSL",
      "--connect-timeout",
      "4",
      "-x",
      rawProxyUrl,
      "-m",
      String(maxSec),
      "-w",
      "\n__HTTP_CODE__:%{http_code}",
    ];
    for (const [k, v] of Object.entries(headers)) {
      if (v) args.push("-H", `${k}: ${v}`);
    }
    args.push(url);
    execFile("curl", args, { maxBuffer: 8 * 1024 * 1024, timeout: timeoutMs + 2000 }, (err, stdout) => {
      if (err && !stdout) {
        return resolve({ ok: false, status: 0, html: "", error: err.message });
      }
      const marker = "\n__HTTP_CODE__:";
      const idx = stdout.lastIndexOf(marker);
      const html = idx !== -1 ? stdout.slice(0, idx) : stdout;
      const status = idx !== -1 ? parseInt(stdout.slice(idx + marker.length).trim(), 10) || 0 : 0;
      const ok = status >= 200 && status < 400 && !html.includes("Just a moment...");
      return resolve({ ok, status, html, error: err ? err.message : null });
    });
  });
}

async function fetchViaHedgedProxy(url, headers = {}, timeoutMs = 8000) {
  // Hedge 2 rotating proxy peers in parallel and return whichever responds first
  const p1 = curlViaProxy(url, headers, timeoutMs);
  const p2 = curlViaProxy(url, headers, timeoutMs);
  const firstWinner = await Promise.any([
    p1.then((r) => (r.ok ? r : Promise.reject(r))),
    p2.then((r) => (r.ok ? r : Promise.reject(r))),
  ]).catch(() => null);
  if (firstWinner) return firstWinner;
  return curlViaProxy(url, headers, timeoutMs);
}

async function fetchTextSmart(url, headers = {}, timeoutMs = 6000, trace = null) {
  let host = "";
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {}
  const cached = host ? clearanceCache.get(host) : null;
  const reqHeaders = { ...FOURK_HEADERS, ...headers };
  if (cached && Date.now() - cached.ts < 20 * 60 * 1000) {
    if (cached.cookie) reqHeaders["Cookie"] = cached.cookie;
    if (cached.ua) reqHeaders["User-Agent"] = cached.ua;
  }

  let resStatus = 0;
  let cfHeader = null;
  const preferProxy = Boolean(rawProxyUrl && !proxyInitErr && /greenmotors|hubdrive|gadgetsweb|hblinks/i.test(host));

  if (preferProxy) {
    const c = await fetchViaHedgedProxy(url, reqHeaders, 8000);
    resStatus = c.status;
    if (c.ok) {
      if (trace) trace.push({ url: url.slice(0, 80), status: c.status, via: "proxy-curl" });
      return { ok: true, status: c.status, html: c.html };
    }
    if (trace) trace.push({ url: url.slice(0, 80), status: c.status, error: c.error, via: "proxy-curl" });
  } else {
    try {
      const r = await fetch(url, {
        headers: reqHeaders,
        redirect: "follow",
        signal: AbortSignal.timeout(timeoutMs),
      });
      resStatus = r.status;
      cfHeader = r.headers.get("cf-mitigated");
      if (r.ok) {
        const html = await r.text();
        if (!cfHeader && !html.includes("Just a moment...")) {
          if (trace) trace.push({ url: url.slice(0, 80), status: r.status, via: "direct" });
          return { ok: true, status: r.status, html };
        }
      }
    } catch (e) {
      if (trace) trace.push({ url: url.slice(0, 80), error: e.message, via: "direct" });
    }

    if (rawProxyUrl && !proxyInitErr && (resStatus === 403 || cfHeader)) {
      const c = await curlViaProxy(url, reqHeaders, 12000);
      resStatus = c.status;
      if (c.ok) {
        if (trace) trace.push({ url: url.slice(0, 80), status: c.status, via: "proxy-fallback" });
        return { ok: true, status: c.status, html: c.html };
      }
      if (trace) trace.push({ url: url.slice(0, 80), status: c.status, error: c.error, via: "proxy-fallback" });
    }
  }

  // Avoid retrying Byparr in the same resolve call if it already failed recently
  const lastSolverFail = trace && trace.find((t) => t.solverFailed);
  if (!lastSolverFail) {
    try {
      const sRes = await fetch(SOLVER_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cmd: "request.get", url, maxTimeout: 15000 }),
        signal: AbortSignal.timeout(17000),
      });
      if (sRes.ok) {
        const data = await sRes.json();
        const sol = data?.solution;
        if (sol?.response && (!sol.status || sol.status < 400) && !sol.response.includes("Just a moment...")) {
          const cookieStr = Array.isArray(sol.cookies)
            ? sol.cookies.map((c) => `${c.name}=${c.value}`).join("; ")
            : "";
          if (host && cookieStr) {
            clearanceCache.set(host, { cookie: cookieStr, ua: sol.userAgent || UA, ts: Date.now() });
          }
          if (trace) trace.push({ url: url.slice(0, 80), status: sol.status || 200, via: "solver" });
          return { ok: true, status: sol.status || 200, html: sol.response };
        }
        if (trace) {
          trace.push({
            url: url.slice(0, 80),
            status: resStatus,
            cf: cfHeader,
            solverFailed: true,
            solverStatus: sol?.status ?? sRes.status,
            solverMsg: data?.message || data?.status || null,
          });
        }
      } else if (trace) {
        trace.push({ url: url.slice(0, 80), status: resStatus, cf: cfHeader, solverFailed: true, solverHttp: sRes.status });
      }
    } catch (e) {
      if (trace) trace.push({ url: url.slice(0, 80), status: resStatus, cf: cfHeader, solverFailed: true, solverErr: e.message });
    }
  }

  if (trace) trace.push({ url: url.slice(0, 80), status: resStatus, cf: cfHeader, via: "failed" });
  return { ok: false, status: resStatus, html: "" };
}

async function resolveDriveToDirect(driveUrl, trace = null) {
  try {
    const normDriveUrl = driveUrl.replace(/hubcloud\.(ink|dad|cx|lol|top|rocks|site|buzz|ist)/gi, "hubcloud.mov");
    const hc = await fetchTextSmart(normDriveUrl, { Referer: normDriveUrl }, 6000, trace);
    if (!hc.ok) return null;
    const hcHtml = hc.html;
    const phpMatch = hcHtml.match(/var\s+url\s*=\s*['"]([^'"]+)['"]/i) ||
                     hcHtml.match(/<a\s+[^>]*id=['"]download['"][^>]*href=['"]([^"']+)['"]/i);
    if (!phpMatch) return null;

    let phpUrl = phpMatch[1].startsWith("http")
      ? phpMatch[1]
      : `https://${new URL(normDriveUrl).host}/${phpMatch[1].replace(/^\/+/, "")}`;
    phpUrl = phpUrl.replace(/hubcloud\.(ink|dad|cx|lol|top|rocks|site|buzz|ist)/gi, "hubcloud.mov");

    const php = await fetchTextSmart(phpUrl, { Referer: normDriveUrl }, 6000, trace);
    if (!php.ok) return null;
    const phpHtml = php.html;

    const genLinks = [...phpHtml.matchAll(/<a\s+[^>]*href=['"]([^"']+)['"][^>]*>(.*?)<\/a>/gis)].map((m) => ({
      href: m[1].replace(/&amp;/g, "&"),
      text: m[2].replace(/<[^>]+>/g, "").trim(),
    })).filter((l) => l.href && !l.href.startsWith("#") && !l.href.includes("telegram") && !l.href.includes("gamerxyt.com"));

    // 1. Direct Cloudflare R2 / Download File / FSL / PixelServer (fast, no redirect loop)
    const directR2 = genLinks.find(
      (l) =>
        l.href.includes("cloudflarestorage") ||
        l.href.includes("r2.dev") ||
        l.text.includes("Download File") ||
        l.text.includes("PixelServer") ||
        l.text.includes("FSL")
    );
    if (directR2) {
      if (directR2.href.includes("pixeldrain.com/u/")) {
        return directR2.href.replace("pixeldrain.com/u/", "pixeldrain.com/api/file/");
      }
      return directR2.href;
    }

    // 2. 10Gbps Pixel / Google direct redirect stream
    const worker10G = genLinks.find(
      (l) => l.href.includes("pixel.hubcloud") || l.href.includes("gpdl.hubcloud") || l.text.includes("10Gbps")
    );
    if (worker10G) {
      try {
        const rawUrl = worker10G.href;
        const r1 = await fetch(rawUrl, {
          redirect: "manual",
          headers: { Referer: phpUrl, ...FOURK_HEADERS },
          signal: AbortSignal.timeout(6000),
        });
        const loc1 = r1.headers.get("location");
        if (loc1) {
          let directLoc = loc1;
          try {
            const u1 = new URL(loc1);
            if (u1.searchParams.has("link")) {
              directLoc = u1.searchParams.get("link");
            } else {
              const r2 = await fetch(loc1, {
                redirect: "manual",
                headers: { Referer: rawUrl, ...FOURK_HEADERS },
                signal: AbortSignal.timeout(6000),
              });
              const loc2 = r2.headers.get("location");
              if (loc2) {
                const u2 = new URL(loc2);
                directLoc = u2.searchParams.get("link") || loc2;
              }
            }
          } catch {}
          if (directLoc && (directLoc.startsWith("http://") || directLoc.startsWith("https://"))) {
            return directLoc;
          }
        }
      } catch {
        /* continue to next link */
      }
    }

    // 3. Direct workers.dev file
    const workerDirect = genLinks.find(
      (l) => l.href.includes(".workers.dev") && (l.href.includes(".mkv") || l.href.includes(".mp4"))
    );
    if (workerDirect) return workerDirect.href;

    // 4. PixelDrain file
    const pxl = genLinks.find((l) => l.href.includes("pixeldrain"));
    if (pxl) return pxl.href.replace("/u/", "/api/file/");

    return null;
  } catch {
    return null;
  }
}

async function resolveProtectorToDrive(targetUrl, trace = null) {
  if (targetUrl.includes("hubcloud.") && targetUrl.includes("/drive/")) return targetUrl;
  try {
    const red = await fetchTextSmart(targetUrl, {}, 6000, trace);
    if (!red.ok) return null;
    const resolved = resolveRedirectUrl(red.html) || targetUrl;
    if (resolved.includes("hubcloud.") && resolved.includes("/drive/")) return resolved;

    // Intermediate hblinks/hubdrive page
    const h = await fetchTextSmart(resolved, { Referer: targetUrl }, 6000, trace);
    if (h.ok) {
      const m = h.html.match(/href=['"](https?:\/\/[^'"\s>]*(?:hubcloud|hubdrive)\.[^'"\s>]*\/drive\/[^'"\s>]+)['"]/i);
      if (m) return m[1];
    }
  } catch {}
  return null;
}

async function resolve4kHubStreams({ title, year, type = "movie", season = 1, episode = 1, trace = null }) {
  const cacheKey = `${type}:${String(title).toLowerCase()}:${year || ""}:${season}:${episode}`;
  const cached = resolveCache.get(cacheKey);
  if (cached && Date.now() - cached.ts < 60 * 60 * 1000) {
    if (trace) trace.push({ cache: "hit", count: cached.streams.length });
    return cached.streams;
  }

  const streams = [];
  try {
    const hostBase = await getFourKHost();
    const cleanTitle = title.replace(/[:!?\-]/g, " ").replace(/\s+/g, " ").trim();
    const queryStr = year ? `${cleanTitle} ${year}` : cleanTitle;
    const searchUrl = `${hostBase}/?s=${encodeURIComponent(queryStr)}`;
    const sRes = await fetchTextSmart(searchUrl, {}, 6000, trace);
    if (!sRes.ok) return streams;
    const sHtml = sRes.html;

    // Parse 4KHDHub .movie-card results cleanly, fallback to generic movie/series links
    const targetFormat = type === "tv" ? "Series" : "Movies";
    const cardChunks = sHtml.split(/class=['"][^'"]*movie-card[^'"]*['"]/i);
    const cards = [];
    for (let i = 1; i < cardChunks.length; i++) {
      const prefix = cardChunks[i - 1].slice(-180);
      const hrefMatch = prefix.match(/href=['"]([^"']+)['"][^>]*$/i) || cardChunks[i].slice(0, 120).match(/href=['"]([^"']+)['"]/i);
      const body = cardChunks[i].slice(0, 1500);
      const titleM = body.match(/movie-card-title[^>]*>([\s\S]*?)<\//i);
      const metaM = body.match(/movie-card-meta[^>]*>([\s\S]*?)<\//i);
      const fmtM = body.match(/movie-card-format[^>]*>([\s\S]*?)<\//i);
      if (!hrefMatch) continue;
      cards.push({
        href: hrefMatch[1],
        text: (titleM ? titleM[1] : "").replace(/<[^>]+>/g, " ").trim(),
        meta: (metaM ? metaM[1] : "").replace(/<[^>]+>/g, " ").trim(),
        format: (fmtM ? fmtM[1] : "").replace(/<[^>]+>/g, " ").trim(),
      });
    }

    let matched = null;
    if (cards.length > 0) {
      const formatCards = cards.filter((c) => !c.format || c.format.toLowerCase().includes(targetFormat.toLowerCase()));
      const pool = formatCards.length > 0 ? formatCards : cards;
      if (year) {
        matched = pool.find((c) => {
          const cy = parseInt(c.meta, 10);
          return !isNaN(cy) && Math.abs(cy - Number(year)) <= 1;
        });
      }
      if (!matched) matched = pool[0];
    }

    if (!matched) {
      const linkMatches = [...sHtml.matchAll(/<a\s+[^>]*href=['"]([^"']+)['"][^>]*>(.*?)<\/a>/gis)]
        .map((m) => ({
          href: m[1],
          text: m[2].replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim(),
        }))
        .filter((l) =>
          (type === "tv" ? l.href.includes("series") : l.href.includes("movie")) &&
          !l.href.includes("/category/") &&
          !l.href.includes("/tag/")
        );
      if (linkMatches.length > 0) {
        matched = (year && linkMatches.find((l) => l.text.includes(String(year)))) || linkMatches[0];
      }
    }

    if (!matched) return streams;

    const postUrl = matched.href.startsWith("http")
      ? matched.href
      : `${hostBase}${matched.href.startsWith("/") ? "" : "/"}${matched.href}`;

    const postRes = await fetchTextSmart(postUrl, {}, 6000, trace);
    if (!postRes.ok) return streams;
    const postHtml = postRes.html;

    if (type === "tv") {
      const epNum = String(episode).padStart(2, "0");
      const patterns = [`Episode-${epNum}`, `Episode-${episode}`, `Episode ${epNum}`, `Episode ${episode}`];
      let targetRedirectUrl = null;
      for (const pat of patterns) {
        const idx = postHtml.indexOf(pat);
        if (idx !== -1) {
          const chunk = postHtml.substring(idx, idx + 1600);
          const m = chunk.match(/href=['"](https?:\/\/[^'"\s>]*(?:greenmotors|hubcloud|hubdrive|gadgetsweb)[^'"\s>]*)['"]/i);
          if (m) {
            targetRedirectUrl = m[1];
            break;
          }
        }
      }
      if (targetRedirectUrl) {
        const driveUrl = await resolveProtectorToDrive(targetRedirectUrl, trace);
        if (driveUrl) {
          const directUrl = await resolveDriveToDirect(driveUrl, trace);
          if (directUrl) {
            streams.push({
              id: "hubcloud-tv-direct",
              name: "MOON [1080p] · Dual Audio Direct",
              server: "MOON",
              language: "hi",
              languageName: "Hindi + English Dual",
              quality: "1080p",
              url: directUrl,
              rawUrl: directUrl,
              type: "video",
              format: "video",
              subtitles: [],
            });
          }
        }
      }
    } else {
      // Movie: Parse .download-item blocks (or file-title fallback)
      // Prefer lighter 2160p WEB-DL / non-REMUX encodes over 50+ GB BluRay REMUX for smooth streaming
      const parts = postHtml.split(/class=['"][^'"]*(?:download-item|file-title)[^'"]*['"][^>]*>/i);
      const fourKCandidates = [];
      let tenEightyLink = null;

      for (let i = 1; i < parts.length; i++) {
        const chunk = parts[i].substring(0, 2800);
        const titleM = chunk.match(/(?:file-title[^>]*>)?([^<]{6,180})/i);
        const fileTitle = (titleM ? titleM[1] : "").replace(/\s+/g, " ").trim();
        const m = chunk.match(/href=['"](https?:\/\/[^'"\s>]*(?:greenmotors|hubcloud|hubdrive|gadgetsweb|hblinks)[^'"\s>]*)['"][^>]*>[\s\S]*?(?:HubCloud|HubDrive)/i) ||
                  chunk.match(/href=['"](https?:\/\/[^'"\s>]*(?:greenmotors|hubcloud|hubdrive|gadgetsweb|hblinks)[^'"\s>]*)['"]/i);
        if (!m) continue;

        const fullLabel = fileTitle + " " + chunk.slice(0, 500);
        const is4K = /2160p|\b4k\b/i.test(fullLabel);
        const is1080 = /1080p/i.test(fullLabel);

        if (is4K) {
          const isRemux = /\bremux\b/i.test(fullLabel);
          const isWebDl = /web-?dl|webrip/i.test(fullLabel);
          const rank = isWebDl && !isRemux ? 0 : (!isRemux ? 1 : 2);
          fourKCandidates.push({ title: fileTitle, url: m[1], rank });
        } else if (is1080 && !tenEightyLink) {
          tenEightyLink = { title: fileTitle, url: m[1] };
        }
      }

      fourKCandidates.sort((a, b) => a.rank - b.rank);
      const fourKLink = fourKCandidates[0] || null;

      if (fourKLink) {
        const driveUrl = await resolveProtectorToDrive(fourKLink.url, trace);
        if (driveUrl) {
          const directUrl = await resolveDriveToDirect(driveUrl, trace);
          if (directUrl) {
            streams.push({
              id: "hubcloud-4k",
              name: "MOON [4K UHD] · Dual Audio Direct",
              server: "MOON",
              language: "hi",
              languageName: "Hindi + English Dual [4K UHD]",
              quality: "4K",
              url: directUrl,
              rawUrl: directUrl,
              type: "video",
              format: "video",
              subtitles: [],
            });
          }
        }
      }

      if (!streams.length && tenEightyLink) {
        const driveUrl = await resolveProtectorToDrive(tenEightyLink.url, trace);
        if (driveUrl) {
          const directUrl = await resolveDriveToDirect(driveUrl, trace);
          if (directUrl) {
            streams.push({
              id: "hubcloud-1080p",
              name: "HubCloud [1080p] · Dual Audio Direct",
              server: "hubcloud",
              language: "hi",
              languageName: "Hindi + English Dual",
              quality: "1080p",
              url: directUrl,
              rawUrl: directUrl,
              type: "video",
              format: "video",
              subtitles: [],
            });
          }
        }
      }
    }
    if (streams.length > 0) {
      resolveCache.set(cacheKey, { streams, ts: Date.now() });
    }
  } catch (err) {
    console.warn("resolve4kHubStreams error:", err);
  }
  return streams;
}

app.get("/health", (req, res) => {
  res.json({ ok: true, service: "hubcloud-4k-resolver", ffmpeg: Boolean(ffmpegPath) });
});

app.get("/debug", async (req, res) => {
  try {
    if (req.query.downBytes) {
      const total = Math.min(25 * 1024 * 1024, Math.max(1024, Number(req.query.downBytes) || 8 * 1024 * 1024));
      res.setHeader("Content-Type", "application/octet-stream");
      res.setHeader("Cache-Control", "no-store");
      const chunk = Buffer.alloc(64 * 1024, 0x41);
      let sent = 0;
      const writeMore = () => {
        while (sent < total) {
          const toWrite = Math.min(chunk.length, total - sent);
          const ok = res.write(toWrite === chunk.length ? chunk : chunk.subarray(0, toWrite));
          sent += toWrite;
          if (!ok) {
            res.once("drain", writeMore);
            return;
          }
        }
        res.end();
      };
      writeMore();
      return;
    }

    if (req.query.pullUrl) {
      const target = String(req.query.pullUrl);
      const t0 = Date.now();
      let bytes = 0;
      let status = 0;
      try {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 5000);
        const r = await fetch(target, { headers: { "User-Agent": UA }, signal: ctrl.signal });
        status = r.status;
        if (r.body) {
          for await (const ch of r.body) {
            bytes += ch.length;
            if (Date.now() - t0 >= 4500) {
              ctrl.abort();
              break;
            }
          }
        }
        clearTimeout(timer);
      } catch {}
      const sec = Math.max(0.1, (Date.now() - t0) / 1000);
      return res.json({ status, bytes, sec: Number(sec.toFixed(2)), mbps: Number(((bytes * 8) / sec / 1e6).toFixed(2)) });
    }

    let exists = false;
    if (ffmpegPath && fs.existsSync(ffmpegPath)) {
      exists = true;
      try { fs.chmodSync(ffmpegPath, 0o755); } catch {}
    }
    const versionRun = exists ? spawnSync(ffmpegPath, ["-version"]) : null;
    let urlTest = null;
    if (req.query.url) {
      try {
        const uRes = await fetch(req.query.url, {
          headers: { "User-Agent": UA },
          signal: AbortSignal.timeout(5000),
        });
        urlTest = {
          status: uRes.status,
          headers: Object.fromEntries(uRes.headers.entries()),
        };
      } catch (e) {
        urlTest = { error: e.message };
      }
    }
    let solverPing = null;
    try {
      const rootSolverUrl = SOLVER_URL.replace(/\/v1\/?$/, "/");
      const pRes = await fetch(rootSolverUrl, { signal: AbortSignal.timeout(2000) });
      solverPing = { status: pRes.status, body: (await pRes.text()).slice(0, 160) };
    } catch (e) {
      solverPing = { error: e.message };
    }
    let solverTest = null;
    if (req.query.solverUrl) {
      try {
        const sRes = await fetch(SOLVER_URL, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ cmd: "request.get", url: String(req.query.solverUrl), maxTimeout: 18000 }),
          signal: AbortSignal.timeout(20000),
        });
        const data = await sRes.json().catch(() => null);
        const sol = data?.solution;
        solverTest = {
          http: sRes.status,
          status: data?.status,
          message: data?.message,
          solStatus: sol?.status,
          cookies: Array.isArray(sol?.cookies) ? sol.cookies.length : 0,
          hasRedirectO: Boolean(sol?.response && /['"]o['"]/.test(sol.response)),
          snippet: sol?.response ? sol.response.slice(0, 200) : null,
        };
      } catch (e) {
        solverTest = { error: e.message };
      }
    }
    res.json({
      platform: process.platform,
      arch: process.arch,
      ffmpegPath,
      exists,
      version: versionRun?.stdout ? versionRun.stdout.toString().split("\n")[0] : null,
      spawnError: versionRun?.error ? versionRun.error.message : null,
      hasProxy: Boolean(rawProxyUrl && !proxyInitErr),
      proxyHost,
      proxyInitErr,
      solverPing,
      solverTest,
      urlTest,
    });
  } catch (err) {
    res.json({ error: err.message, stack: err.stack });
  }
});

app.get("/stream", async (req, res) => {
  const targetUrl = req.query.url;
  if (!targetUrl) return res.status(400).send("Missing url");

  if (ffmpegPath && fs.existsSync(ffmpegPath)) {
    try { fs.chmodSync(ffmpegPath, 0o755); } catch {}
  }

  res.setHeader("Content-Type", "video/mp4");
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "*");
  res.setHeader("Access-Control-Expose-Headers", "X-Video-Duration");
  res.setHeader("Cache-Control", "no-cache");

  if (req.query.duration) {
    const dVal = parseFloat(req.query.duration);
    if (dVal > 0 && isFinite(dVal)) {
      res.setHeader("X-Video-Duration", dVal.toFixed(2));
    }
  }

  let proc = null;
  let nodeStream = null;
  const abortCtrl = new AbortController();

  const cleanup = () => {
    try { abortCtrl.abort(); } catch {}
    try { nodeStream?.destroy(); } catch {}
    try { proc?.kill("SIGKILL"); } catch {}
  };

  req.on("close", cleanup);
  res.on("close", cleanup);

  function openUpstreamStream(urlStr, redirectsLeft = 5) {
    return new Promise((resolve, reject) => {
      let parsed;
      try {
        parsed = new URL(urlStr);
      } catch (e) {
        return reject(e);
      }
      const mod = parsed.protocol === "https:" ? https : http;
      const reqUpstream = mod.get(
        urlStr,
        {
          headers: { "User-Agent": UA, "Accept": "*/*" },
          highWaterMark: 2 * 1024 * 1024,
        },
        (upRes) => {
          if (upRes.statusCode >= 300 && upRes.statusCode < 400 && upRes.headers.location && redirectsLeft > 0) {
            upRes.resume();
            const nextUrl = new URL(upRes.headers.location, urlStr).href;
            return openUpstreamStream(nextUrl, redirectsLeft - 1).then(resolve, reject);
          }
          resolve(upRes);
        }
      );
      abortCtrl.signal.addEventListener("abort", () => {
        try { reqUpstream.destroy(); } catch {}
      }, { once: true });
      reqUpstream.on("error", reject);
    });
  }

  try {
    const upstreamRes = await openUpstreamStream(targetUrl);

    if (upstreamRes.statusCode < 200 || upstreamRes.statusCode >= 400) {
      upstreamRes.resume();
      console.error("[upstream error]:", upstreamRes.statusCode, upstreamRes.statusMessage);
      return res.status(502).send("Upstream returned " + upstreamRes.statusCode);
    }

    nodeStream = upstreamRes;

    const isHevc =
      req.query.hevc === "1" ||
      req.query.codec === "hvc1" ||
      req.query.codec === "hevc" ||
      (req.query.quality && req.query.quality.includes("4K")) ||
      (targetUrl && (targetUrl.toLowerCase().includes("4k") || targetUrl.toLowerCase().includes("2160")));

    const args = [
      "-hide_banner",
      "-loglevel", "info",
      "-threads", "0",
      "-fflags", "nobuffer",
      "-analyzeduration", "500000",
      "-probesize", "500000",
      "-i", "pipe:0",
      "-map", "0:v:0",
      "-map", "0:a:0",
      "-sn",
      "-dn",
      "-c:v", "copy",
    ];

    if (isHevc) {
      args.push("-tag:v", "hvc1");
    }

    args.push(
      "-c:a", "aac",
      "-b:a", "128k",
      "-ac", "2",
      "-max_muxing_queue_size", "4096",
      "-movflags", "frag_keyframe+empty_moov+default_base_moof",
      "-f", "mp4",
      "pipe:1"
    );

    proc = spawn(ffmpegPath, args);

    nodeStream.on("error", (e) => {
      if (e.name !== "AbortError") console.warn("[upstream stream error]:", e.message);
      cleanup();
    });

    proc.stdin.on("error", (e) => {
      if (e.code !== "EPIPE") console.warn("[ffmpeg stdin error]:", e.message);
    });

    proc.stdout.pipe(res);

    let durationParsed = false;
    let stderrAcc = "";
    proc.stderr.on("data", (d) => {
      const text = d.toString();
      if (!durationParsed && !res.headersSent) {
        stderrAcc += text;
        const m = stderrAcc.match(/Duration:\s*(\d+):(\d+):(\d+\.?\d*)/);
        if (m) {
          const h = parseFloat(m[1]);
          const mi = parseFloat(m[2]);
          const s = parseFloat(m[3]);
          const total = h * 3600 + mi * 60 + s;
          if (total > 0) {
            durationParsed = true;
            try {
              res.setHeader("X-Video-Duration", total.toFixed(2));
            } catch {}
          }
        }
      }
      if (text.includes("error") || text.includes("Error") || text.includes("fatal")) {
        console.warn("[ffmpeg stderr]:", text.slice(0, 200));
      }
    });

    proc.on("error", (err) => {
      console.error("[ffmpeg spawn error]:", err);
      if (!res.headersSent) res.status(500).send("FFmpeg spawn error");
      cleanup();
    });

    nodeStream.pipe(proc.stdin);
  } catch (err) {
    if (err.name !== "AbortError") {
      console.error("[stream handler error]:", err);
      if (!res.headersSent) res.status(500).send(err.message);
    }
    cleanup();
  }
});

app.get("/resolve", async (req, res) => {
  const { title, year, type = "movie", season = 1, episode = 1, debug } = req.query;
  if (!title) {
    return res.status(400).json({ ok: false, error: "Missing title parameter" });
  }

  const trace = debug === "1" ? [] : null;
  try {
    const streams = await resolve4kHubStreams({
      title: String(title),
      year: year ? String(year) : null,
      type: String(type),
      season: Number(season) || 1,
      episode: Number(episode) || 1,
      trace,
    });

    const host = req.get("host") || "hubcloud-resolver.onrender.com";
    const proto = req.protocol === "http" && !host.includes("localhost") ? "https" : req.protocol;
    const baseUrl = `${proto}://${host}`;

    const formattedStreams = streams.map((s) => {
      if (s.quality === "4K" || s.id === "hubcloud-4k") {
        return {
          ...s,
          url: `${baseUrl}/stream?url=${encodeURIComponent(s.rawUrl || s.url)}`,
          rawUrl: s.rawUrl || s.url,
          type: "fmp4",
          format: "fmp4",
        };
      }
      return s;
    });

    return res.json({
      ok: formattedStreams.length > 0,
      streams: formattedStreams,
      ...(trace ? { trace } : {}),
    });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err?.message || String(err) });
  }
});

app.listen(PORT, () => {
  console.log(`HubCloud 4K Resolver listening on port ${PORT}`);
});
