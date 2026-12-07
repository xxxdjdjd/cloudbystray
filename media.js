/* ============================================================
   Cloud — media helpers
   Small, self-contained tools used by app.js and player.js:
   - read cover art + title/artist from MP3 (ID3), FLAC and M4A files
   - make small preview images (so cards never download a full-size photo)
   - render PDFs (first page for cards, every page for the viewer)
   - pick ambient colours from cover art
   Nothing here touches the app's state.
   ============================================================ */
"use strict";

const Media = (() => {
  const THUMB_SIDE = 720;            // longest side of a stored preview image
  const MAX_TAG_BYTES = 12 * 1024 * 1024;

  /* ---------- Reading bytes: from a File, or from a URL with Range requests ---------- */
  function blobSource(blob) {
    return {
      size: blob.size,
      read: async (start, len) => {
        const end = Math.min(blob.size, start + len);
        return end > start ? new Uint8Array(await blob.slice(start, end).arrayBuffer()) : new Uint8Array(0);
      },
    };
  }
  function urlSource(url, size) {
    return {
      size,
      read: async (start, len) => {
        const last = Math.min(size, start + len) - 1;
        if (last < start) return new Uint8Array(0);
        const res = await fetch(url, { headers: { Range: `bytes=${start}-${last}` } });
        if (res.status === 206) return new Uint8Array(await res.arrayBuffer());
        if (res.status !== 200) throw new Error(`read failed (${res.status})`);
        // The server ignored the Range header and is sending the whole file: keep only what we need, then stop.
        const reader = res.body && res.body.getReader ? res.body.getReader() : null;
        if (!reader) return new Uint8Array(await res.arrayBuffer()).subarray(start, last + 1);
        const chunks = [];
        let seen = 0;
        while (seen < last + 1) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
          seen += value.length;
        }
        try { await reader.cancel(); } catch { /* already closed */ }
        const all = new Uint8Array(seen);
        let off = 0;
        for (const c of chunks) { all.set(c, off); off += c.length; }
        return all.subarray(start, Math.min(seen, last + 1));
      },
    };
  }
  /* A small look-ahead window so parsers can ask for a few bytes at a time without a request each. */
  function windowed(src) {
    let start = 0, buf = new Uint8Array(0);
    return {
      size: src.size,
      async get(pos, len) {
        if (pos < 0 || len < 0) return new Uint8Array(0);
        len = Math.min(len, Math.max(0, src.size - pos));
        if (pos >= start && pos + len <= start + buf.length) return buf.subarray(pos - start, pos - start + len);
        const chunk = await src.read(pos, Math.max(len, 262144));
        start = pos; buf = chunk;
        return buf.subarray(0, Math.min(len, buf.length));
      },
    };
  }

  /* ---------- Tiny binary helpers ---------- */
  const be24 = (b, o) => (b[o] << 16) | (b[o + 1] << 8) | b[o + 2];
  const be32 = (b, o) => ((b[o] * 16777216) + (b[o + 1] << 16) + (b[o + 2] << 8) + b[o + 3]);
  const le32 = (b, o) => (b[o] + (b[o + 1] << 8) + (b[o + 2] << 16) + (b[o + 3] * 16777216));
  const synchsafe = (b, o) => ((b[o] & 0x7f) << 21) | ((b[o + 1] & 0x7f) << 14) | ((b[o + 2] & 0x7f) << 7) | (b[o + 3] & 0x7f);
  const ascii = (b, o, n) => { let s = ""; for (let i = 0; i < n && o + i < b.length; i++) s += String.fromCharCode(b[o + i]); return s; };
  function decodeText(bytes, enc) {
    try {
      if (enc === 1) {
        if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder("utf-16le").decode(bytes.subarray(2));
        if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder("utf-16be").decode(bytes.subarray(2));
        return new TextDecoder("utf-16le").decode(bytes);
      }
      if (enc === 2) return new TextDecoder("utf-16be").decode(bytes);
      if (enc === 3) return new TextDecoder("utf-8").decode(bytes);
      return new TextDecoder("windows-1252").decode(bytes);
    } catch { return ""; }
  }
  const cleanText = (s) => String(s || "").split("\u0000")[0].replace(/\s+/g, " ").trim().slice(0, 200);
  function unsync(bytes) {
    const out = new Uint8Array(bytes.length);
    let j = 0;
    for (let i = 0; i < bytes.length; i++) {
      out[j++] = bytes[i];
      if (bytes[i] === 0xff && bytes[i + 1] === 0x00) i++;
    }
    return out.subarray(0, j);
  }
  function sniffImageType(b, fallback) {
    if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
    if (b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "image/png";
    if (b.length > 6 && ascii(b, 0, 3) === "GIF") return "image/gif";
    if (b.length > 12 && ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 4) === "WEBP") return "image/webp";
    if (b.length > 2 && b[0] === 0x42 && b[1] === 0x4d) return "image/bmp";
    return /^image\//.test(fallback || "") ? fallback : "";
  }

  /* ---------- MP3 (ID3v2.2 / 2.3 / 2.4) ---------- */
  async function readId3(src) {
    const head = await src.read(0, 10);
    if (head.length < 10 || ascii(head, 0, 3) !== "ID3") return null;
    const ver = head[3], flags = head[5];
    if (ver < 2 || ver > 4) return null;
    const size = Math.min(synchsafe(head, 6), MAX_TAG_BYTES);
    let body = await src.read(10, size);
    if ((flags & 0x80) && ver < 4) body = unsync(body);
    let pos = 0;
    if ((flags & 0x40) && ver >= 3 && body.length > 4) pos = ver === 4 ? synchsafe(body, 0) : be32(body, 0) + 4;
    const idLen = ver === 2 ? 3 : 4, hdrLen = ver === 2 ? 6 : 10;
    const tags = { title: "", artist: "", album: "" };
    const covers = [];
    while (pos + hdrLen <= body.length) {
      if (body[pos] === 0) break; // padding
      const id = ascii(body, pos, idLen);
      const fsize = ver === 2 ? be24(body, pos + 3) : ver === 3 ? be32(body, pos + 4) : synchsafe(body, pos + 4);
      const fflags1 = ver >= 3 ? body[pos + 8] : 0, fflags2 = ver >= 3 ? body[pos + 9] : 0;
      const dataStart = pos + hdrLen;
      if (fsize <= 0 || dataStart + fsize > body.length) break;
      pos = dataStart + fsize;
      let data = body.subarray(dataStart, dataStart + fsize);
      if (ver === 3) { if (fflags2 & 0xc0) continue; if (fflags2 & 0x20) data = data.subarray(1); }
      if (ver === 4) {
        if (fflags2 & 0x0c) continue; // compressed or encrypted
        if (fflags2 & 0x40) data = data.subarray(1);
        if (fflags2 & 0x01) data = data.subarray(4);
        if (fflags2 & 0x02) data = unsync(data);
      }
      void fflags1;
      if (id === "TIT2" || id === "TT2") tags.title = cleanText(decodeText(data.subarray(1), data[0]));
      else if (id === "TPE1" || id === "TP1") tags.artist = cleanText(decodeText(data.subarray(1), data[0]));
      else if (id === "TALB" || id === "TAL") tags.album = cleanText(decodeText(data.subarray(1), data[0]));
      else if (id === "APIC" || id === "PIC") {
        const enc = data[0];
        let p = 1, mime = "";
        if (id === "PIC") {
          const f = ascii(data, 1, 3).toLowerCase();
          mime = f === "jpg" ? "image/jpeg" : `image/${f}`;
          p = 4;
        } else {
          let e = p;
          while (e < data.length && data[e] !== 0) e++;
          mime = ascii(data, p, e - p).toLowerCase();
          p = e + 1;
        }
        const type = data[p++];
        if (enc === 0 || enc === 3) { while (p < data.length && data[p] !== 0) p++; p += 1; }
        else { while (p + 1 < data.length && !(data[p] === 0 && data[p + 1] === 0)) p += 2; p += 2; }
        const bytes = data.subarray(p);
        if (bytes.length > 64) covers.push({ type, mime, bytes });
      }
    }
    const best = covers.find((c) => c.type === 3) || covers[0] || null;
    return { ...tags, cover: best ? { mime: sniffImageType(best.bytes, best.mime) || "image/jpeg", bytes: best.bytes } : null };
  }

  /* ---------- FLAC ---------- */
  async function readFlac(src) {
    const w = windowed(src);
    const sig = await w.get(0, 4);
    if (ascii(sig, 0, 4) !== "fLaC") return null;
    let pos = 4;
    const out = { title: "", artist: "", album: "", cover: null };
    let bestType = -1;
    for (let guard = 0; guard < 64; guard++) {
      const h = await w.get(pos, 4);
      if (h.length < 4) break;
      const last = (h[0] & 0x80) !== 0, type = h[0] & 0x7f, len = be24(h, 1);
      pos += 4;
      if ((type === 4 || type === 6) && len > 0 && len <= MAX_TAG_BYTES) {
        const d = await w.get(pos, len);
        if (d.length === len) {
          if (type === 4) {
            let p = 4 + le32(d, 0);
            const n = le32(d, p); p += 4;
            for (let i = 0; i < n && p + 4 <= d.length; i++) {
              const l = le32(d, p); p += 4;
              const entry = new TextDecoder("utf-8").decode(d.subarray(p, p + l)); p += l;
              const eq = entry.indexOf("=");
              if (eq < 1) continue;
              const k = entry.slice(0, eq).toUpperCase(), v = cleanText(entry.slice(eq + 1));
              if (k === "TITLE" && !out.title) out.title = v;
              else if (k === "ARTIST" && !out.artist) out.artist = v;
              else if (k === "ALBUM" && !out.album) out.album = v;
            }
          } else {
            const picType = be32(d, 0);
            const mimeLen = be32(d, 4);
            let p = 8 + mimeLen;
            const mime = ascii(d, 8, mimeLen).toLowerCase();
            const descLen = be32(d, p); p += 4 + descLen + 16;
            const dataLen = be32(d, p); p += 4;
            const bytes = d.subarray(p, p + dataLen);
            if (bytes.length > 64 && (!out.cover || (picType === 3 && bestType !== 3))) {
              out.cover = { mime: sniffImageType(bytes, mime) || "image/jpeg", bytes: bytes.slice() };
              bestType = picType;
            }
          }
        }
      }
      pos += len;
      if (last) break;
    }
    return out;
  }

  /* ---------- M4A / MP4 ---------- */
  function mp4Children(buf, start, end) {
    const out = [];
    let p = start;
    while (p + 8 <= end) {
      let size = be32(buf, p);
      const type = ascii(buf, p + 4, 4);
      let hdr = 8;
      if (size === 1) { size = be32(buf, p + 12); hdr = 16; }
      else if (size === 0) size = end - p;
      if (size < hdr || p + size > end) break;
      out.push({ type, start: p + hdr, end: p + size });
      p += size;
    }
    return out;
  }
  async function readMp4(src) {
    const w = windowed(src);
    const ftyp = await w.get(0, 12);
    if (ascii(ftyp, 4, 4) !== "ftyp") return null;
    let pos = 0, moov = null;
    for (let guard = 0; guard < 96 && pos + 8 <= src.size; guard++) {
      const h = await w.get(pos, 16);
      if (h.length < 8) break;
      let size = be32(h, 0), hdr = 8;
      const type = ascii(h, 4, 4);
      if (size === 1) { if (h.length < 16) break; size = be32(h, 12); hdr = 16; }
      else if (size === 0) size = src.size - pos;
      if (size < hdr) break;
      if (type === "moov") {
        if (size > MAX_TAG_BYTES) return null;
        moov = await src.read(pos + hdr, size - hdr);
        break;
      }
      pos += size;
    }
    if (!moov) return null;
    const find = (list, type) => list.find((c) => c.type === type);
    const udta = find(mp4Children(moov, 0, moov.length), "udta");
    if (!udta) return null;
    const meta = find(mp4Children(moov, udta.start, udta.end), "meta");
    if (!meta) return null;
    const ilst = find(mp4Children(moov, meta.start + 4, meta.end), "ilst"); // "meta" has 4 bytes of version/flags
    if (!ilst) return null;
    const out = { title: "", artist: "", album: "", cover: null };
    for (const item of mp4Children(moov, ilst.start, ilst.end)) {
      const dataBox = find(mp4Children(moov, item.start, item.end), "data");
      if (!dataBox) continue;
      const kind = be32(moov, dataBox.start);
      const payload = moov.subarray(dataBox.start + 8, dataBox.end);
      if (item.type === "\u00a9nam") out.title = cleanText(decodeText(payload, 3));
      else if (item.type === "\u00a9ART" || (item.type === "aART" && !out.artist)) out.artist = cleanText(decodeText(payload, 3));
      else if (item.type === "\u00a9alb") out.album = cleanText(decodeText(payload, 3));
      else if (item.type === "covr" && payload.length > 64 && !out.cover) {
        out.cover = { mime: sniffImageType(payload, kind === 14 ? "image/png" : "image/jpeg") || "image/jpeg", bytes: payload.slice() };
      }
    }
    return out;
  }

  /** Read title, artist, album and cover art from the start of an audio file. Never throws. */
  async function readAudioTags(src) {
    const empty = { title: "", artist: "", album: "", cover: null };
    try {
      const head = await src.read(0, 12);
      if (head.length < 8) return empty;
      let r = null;
      if (ascii(head, 0, 3) === "ID3") r = await readId3(src);
      else if (ascii(head, 0, 4) === "fLaC") r = await readFlac(src);
      else if (ascii(head, 4, 4) === "ftyp") r = await readMp4(src);
      return r ? { ...empty, ...r } : empty;
    } catch { return empty; }
  }

  /* ---------- Images ---------- */
  async function decodeImage(blob, isSvg) {
    if (!isSvg && typeof createImageBitmap === "function") {
      try {
        const bmp = await createImageBitmap(blob);
        if (bmp.width > 0 && bmp.height > 0) return { src: bmp, w: bmp.width, h: bmp.height, close: () => { try { bmp.close(); } catch { /* ignore */ } } };
        try { bmp.close(); } catch { /* ignore */ }
      } catch { /* fall back to <img> below */ }
    }
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.decoding = "async";
    img.src = url;
    try { await img.decode(); }
    catch { URL.revokeObjectURL(url); throw new Error("This image can't be decoded in this browser."); }
    return { src: img, w: img.naturalWidth || 300, h: img.naturalHeight || 150, close: () => URL.revokeObjectURL(url) };
  }
  function scaledCanvas(src, w, h, maxSide, background) {
    const scale = Math.min(1, maxSide / Math.max(w, h));
    const tw = Math.max(1, Math.round(w * scale)), th = Math.max(1, Math.round(h * scale));
    const c = document.createElement("canvas");
    c.width = tw; c.height = th;
    const ctx = c.getContext("2d");
    if (!ctx) throw new Error("Canvas isn't available.");
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    if (background) { ctx.fillStyle = background; ctx.fillRect(0, 0, tw, th); }
    ctx.drawImage(src, 0, 0, tw, th);
    return c;
  }
  const toBlob = (canvas, type, q) => new Promise((resolve) => canvas.toBlob(resolve, type, q));
  /** Compress a canvas to WebP (keeps transparency); browsers without WebP encoding get JPEG on white. */
  async function packCanvas(canvas) {
    const webp = await toBlob(canvas, "image/webp", 0.82);
    if (webp && webp.type === "image/webp") return { blob: webp, ext: "webp", w: canvas.width, h: canvas.height };
    const flat = document.createElement("canvas");
    flat.width = canvas.width; flat.height = canvas.height;
    const ctx = flat.getContext("2d");
    ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, flat.width, flat.height);
    ctx.drawImage(canvas, 0, 0);
    const jpg = await toBlob(flat, "image/jpeg", 0.85);
    if (!jpg) throw new Error("Couldn't compress the preview.");
    return { blob: jpg, ext: "jpg", w: flat.width, h: flat.height };
  }
  /** Make a small preview image from image bytes (any format the browser can decode). */
  async function makeThumbFromBlob(blob, { svg = false, maxSide = THUMB_SIDE } = {}) {
    const img = await decodeImage(blob, svg);
    try { return await packCanvas(scaledCanvas(img.src, img.w, img.h, maxSide)); }
    finally { img.close(); }
  }

  /* ---------- Colours for the ambient background ---------- */
  function rgbToHsl(r, g, b) {
    r /= 255; g /= 255; b /= 255;
    const max = Math.max(r, g, b), min = Math.min(r, g, b), l = (max + min) / 2;
    let h = 0, s = 0;
    if (max !== min) {
      const d = max - min;
      s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
      h = max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
      h *= 60;
    }
    return [h, s, l];
  }
  const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const hsl = (h, s, l) => `hsl(${Math.round(((h % 360) + 360) % 360)} ${Math.round(s * 100)}% ${Math.round(l * 100)}%)`;
  /** Three pleasant, distinct colours taken from an image (or any canvas-drawable). */
  function paletteFrom(src) {
    const N = 32;
    const c = document.createElement("canvas");
    c.width = N; c.height = N;
    const ctx = c.getContext("2d", { willReadFrequently: true });
    ctx.drawImage(src, 0, 0, N, N);
    let data;
    try { data = ctx.getImageData(0, 0, N, N).data; } catch { return null; }
    const buckets = Array.from({ length: 18 }, () => ({ w: 0, h: 0, hx: 0, hy: 0, s: 0, l: 0 }));
    let total = 0, avgS = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3] < 128) continue;
      const [h, s, l] = rgbToHsl(data[i], data[i + 1], data[i + 2]);
      const weight = 0.04 + s * (1 - Math.abs(2 * l - 1)) * (l < 0.1 || l > 0.94 ? 0.1 : 1);
      const b = buckets[Math.min(17, Math.floor(h / 20))];
      b.w += weight; b.s += s * weight; b.l += l * weight;
      b.hx += Math.cos((h * Math.PI) / 180) * weight; b.hy += Math.sin((h * Math.PI) / 180) * weight;
      total += weight; avgS += s;
    }
    if (!total) return null;
    const picks = [];
    for (const b of buckets.slice().sort((a, z) => z.w - a.w)) {
      if (b.w <= 0) break;
      const hue = ((Math.atan2(b.hy, b.hx) * 180) / Math.PI + 360) % 360;
      const dist = (x) => Math.min(Math.abs(x - hue), 360 - Math.abs(x - hue));
      if (picks.every((p) => dist(p.h) >= 35)) picks.push({ h: hue, s: b.s / b.w, l: b.l / b.w });
      if (picks.length === 3) break;
    }
    const grey = avgS / (data.length / 4) < 0.12;
    while (picks.length < 3) {
      const base = picks[0] || { h: 215, s: 0.4, l: 0.5 };
      picks.push({ h: base.h + 38 * picks.length, s: base.s * 0.9, l: base.l });
    }
    const colors = picks.map((p) => hsl(p.h, grey ? 0.08 : clamp(p.s, 0.45, 0.85), clamp(p.l, 0.38, 0.6)));
    return { colors, base: hsl(picks[0].h, grey ? 0.06 : 0.4, 0.1) };
  }

  /* ---------- A cover for songs that don't have one ---------- */
  function hashString(s) { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; }
  async function generatedCover(seed) {
    const h1 = hashString(seed) % 360, h2 = (h1 + 40 + (hashString(seed + "x") % 70)) % 360;
    const S = 640;
    const c = document.createElement("canvas");
    c.width = S; c.height = S;
    const ctx = c.getContext("2d");
    const g = ctx.createLinearGradient(0, 0, S, S);
    g.addColorStop(0, hsl(h1, 0.72, 0.52)); g.addColorStop(1, hsl(h2, 0.7, 0.4));
    ctx.fillStyle = g; ctx.fillRect(0, 0, S, S);
    const r = ctx.createRadialGradient(S * 0.25, S * 0.2, 10, S * 0.25, S * 0.2, S * 0.8);
    r.addColorStop(0, "rgba(255,255,255,0.28)"); r.addColorStop(1, "rgba(255,255,255,0)");
    ctx.fillStyle = r; ctx.fillRect(0, 0, S, S);
    // music note
    ctx.fillStyle = "rgba(255,255,255,0.92)";
    ctx.strokeStyle = "rgba(255,255,255,0.92)";
    ctx.lineWidth = 22; ctx.lineCap = "round"; ctx.lineJoin = "round";
    ctx.beginPath(); ctx.ellipse(262, 430, 58, 44, -0.35, 0, Math.PI * 2); ctx.fill();
    ctx.beginPath(); ctx.ellipse(430, 392, 58, 44, -0.35, 0, Math.PI * 2); ctx.fill();
    ctx.beginPath(); ctx.moveTo(312, 418); ctx.lineTo(312, 190); ctx.lineTo(480, 150); ctx.lineTo(480, 380); ctx.stroke();
    const blob = await toBlob(c, "image/jpeg", 0.9);
    return {
      blob,
      palette: { colors: [hsl(h1, 0.7, 0.5), hsl(h2, 0.7, 0.46), hsl((h1 + h2) / 2 + 20, 0.65, 0.5)], base: hsl(h1, 0.4, 0.1) },
    };
  }

  /* ---------- PDF (pdf.js, served from this site) ---------- */
  let pdfPromise = null;
  const assetBase = () => new URL("vendor/pdfjs/", document.baseURI).href;
  function loadPdfJs() {
    if (!pdfPromise) {
      pdfPromise = import(new URL("vendor/pdfjs/pdf.min.mjs", document.baseURI).href).then((m) => {
        m.GlobalWorkerOptions.workerSrc = new URL("vendor/pdfjs/pdf.worker.min.mjs", document.baseURI).href;
        return m;
      }).catch((e) => { pdfPromise = null; throw e; });
    }
    return pdfPromise;
  }
  function pdfOptions(extra) {
    const base = assetBase();
    return { ...extra, cMapUrl: `${base}cmaps/`, cMapPacked: true, standardFontDataUrl: `${base}standard_fonts/`, wasmUrl: `${base}wasm/`, iccUrl: `${base}iccs/`, isEvalSupported: false, enableXfa: false };
  }
  async function pdfThumb(bytes) {
    const pdfjs = await loadPdfJs();
    const task = pdfjs.getDocument(pdfOptions({ data: bytes }));
    try {
      const doc = await task.promise;
      const page = await doc.getPage(1);
      const v1 = page.getViewport({ scale: 1 });
      const vp = page.getViewport({ scale: Math.min(3, 640 / v1.width) });
      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(vp.width)); canvas.height = Math.max(1, Math.round(vp.height));
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvas, viewport: vp }).promise;
      return await packCanvas(canvas);
    } finally { try { await task.destroy(); } catch { /* ignore */ } }
  }

  /** Draw every page of a PDF into `container`, rendering only the pages near the screen (keeps memory low). */
  async function showPdf(container, url, { onFirstPage, onPages, isCurrent }) {
    const pdfjs = await loadPdfJs();
    const task = pdfjs.getDocument(pdfOptions({ url }));
    const doc = await task.promise;
    let io = null;
    const handle = { destroyed: false, destroy() { handle.destroyed = true; try { if (io) io.disconnect(); } catch { /* ignore */ } try { task.destroy(); } catch { /* ignore */ } } };
    if (isCurrent && !isCurrent()) { handle.destroy(); return handle; }
    const first = await doc.getPage(1);
    const v1 = first.getViewport({ scale: 1 });
    const cssWidth = () => Math.max(240, Math.min(900, container.clientWidth - 8 || 600));
    const pages = [];
    io = new IntersectionObserver((entries) => {
      for (const e of entries) {
        const p = e.target.__pdf;
        if (!p || handle.destroyed) continue;
        if (e.isIntersecting) renderPage(p); else releasePage(p);
      }
    }, { root: container, rootMargin: "1100px 0px" });
    async function renderPage(p) {
      if (p.state !== "idle" || handle.destroyed) return;
      p.state = "rendering";
      try {
        const page = p.index === 1 ? first : await doc.getPage(p.index);
        if (handle.destroyed) return;
        const w = cssWidth();
        const base = page.getViewport({ scale: 1 });
        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const vp = page.getViewport({ scale: (w / base.width) * dpr });
        const canvas = document.createElement("canvas");
        canvas.width = Math.round(vp.width); canvas.height = Math.round(vp.height);
        canvas.style.width = "100%"; canvas.style.height = "100%";
        const ctx = canvas.getContext("2d");
        ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, canvas.width, canvas.height);
        p.task = page.render({ canvas, viewport: vp });
        await p.task.promise;
        if (handle.destroyed || p.state !== "rendering") return;
        p.box.style.aspectRatio = `${base.width} / ${base.height}`;
        p.box.replaceChildren(canvas);
        p.box.classList.add("is-ready");
        p.state = "ready";
        if (p.index === 1 && onFirstPage) onFirstPage();
      } catch (err) {
        if (err && err.name === "RenderingCancelledException") { p.state = "idle"; return; }
        p.state = "idle";
        if (p.index === 1 && onFirstPage) onFirstPage(err);
      }
    }
    function releasePage(p) {
      if (p.state === "rendering" && p.task) { try { p.task.cancel(); } catch { /* ignore */ } }
      if (p.state === "ready" || p.state === "rendering") {
        p.box.replaceChildren();
        p.box.classList.remove("is-ready");
        p.state = "idle";
      }
    }
    const frag = document.createDocumentFragment();
    for (let i = 1; i <= doc.numPages; i++) {
      const box = document.createElement("div");
      box.className = "pdf-page";
      box.style.aspectRatio = `${v1.width} / ${v1.height}`;
      const p = { index: i, box, state: "idle", task: null };
      box.__pdf = p;
      pages.push(p);
      frag.append(box);
    }
    container.replaceChildren(frag);
    for (const p of pages) io.observe(p.box);
    if (onPages) onPages(doc.numPages);
    return handle;
  }

  return {
    THUMB_SIDE, blobSource, urlSource, readAudioTags,
    decodeImage, makeThumbFromBlob, packCanvas, scaledCanvas,
    paletteFrom, generatedCover, pdfThumb, showPdf, loadPdfJs,
  };
})();
