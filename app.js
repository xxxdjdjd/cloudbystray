/* ============================================================
   Cloud — Supabase-powered file storage
   Settings live in config.js. Database setup lives in supabase-setup.sql.
   ============================================================ */
"use strict";

/* ---------- Config ---------- */
const CONFIG = window.CLOUD_CONFIG || {};
const SUPABASE_URL = String(CONFIG.supabaseUrl || "").trim().replace(/\/+$/, "");
const SUPABASE_KEY = String(CONFIG.supabaseAnonKey || "").trim();
const BUCKET = "user-files";
const pickBackend = (v) => (v === "b2" ? "b2" : "supabase");
const OWNER_EMAILS = (Array.isArray(CONFIG.ownerEmails) ? CONFIG.ownerEmails : [])
  .map((e) => String(e || "").trim().toLowerCase())
  .filter(Boolean);
const OWNER_PLAN = {
  backend: pickBackend(CONFIG.ownerStorageBackend),
  limit: (Number(CONFIG.ownerStorageLimitGB) || 10) * 1024 ** 3,
};
const DEFAULT_PLAN = {
  backend: pickBackend(CONFIG.storageBackend),
  limit: (Number(CONFIG.storageLimitGB) || 1) * 1024 ** 3,
};
const STORAGE_API = "/.netlify/functions/storage";
const MAX_FILE_SIZE = (Number(CONFIG.maxFileSizeMB) || 50) * 1024 * 1024;
/* The signed-in account's plan: owner accounts (listed in config.js) get their own limit and backend. */
function currentPlan() {
  const email = String(state.user?.email || "").trim().toLowerCase();
  return email && OWNER_EMAILS.includes(email) ? OWNER_PLAN : DEFAULT_PLAN;
}
const storageLimit = () => currentPlan().limit;
const PAGE_SIZE = 1000;
const MAX_FOLDER_NAME = 100;
const MAX_FILE_NAME = 255;
const FILE_COLUMNS = "id,name,storage_path,size,mime_type,created_at,folder_id";
const FOLDER_COLUMNS = "id,name,parent_id,created_at";

/* ---------- State ---------- */
const state = {
  db: null,
  user: null,
  files: [],
  folders: [],
  folderId: null,          // null = top level ("All files")
  authMode: "login",
  loadToken: 0,
  libraryReady: false,
  reservedBytes: 0,        // bytes of uploads in progress (for the space check)
  activeUploads: 0,
  shareFile: null,
  hasPins: true,           // false until the database update (is_pinned columns) has been run
  viewList: [],            // files the viewer can step through (everything except songs), in display order
  audioList: [],           // songs in the order they're shown (the music player's queue)
  hasThumbs: true,         // false until the database update (thumb_path column) has been run
  fresh: new Set(),        // ids that should pop in on the next render
  animateNext: true,       // stagger cards in on the next render
};

const $ = (id) => document.getElementById(id);

/* ---------- Icons (static strings only) ---------- */
const ICON_PATHS = {
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2.5v2M12 19.5v2M4.6 4.6l1.4 1.4M18 18l1.4 1.4M2.5 12h2M19.5 12h2M4.6 19.4L6 18M18 6l1.4-1.4"/>',
  moon: '<path d="M20.5 13.4A8.5 8.5 0 1 1 10.6 3.5a6.6 6.6 0 0 0 9.9 9.9z"/>',
  folder: '<path d="M3 7.5A2.5 2.5 0 0 1 5.5 5h3.6l2.2 2.2h7.2A2.5 2.5 0 0 1 21 9.7v7.8a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5z"/>',
  folderPlus: '<path d="M3 7.5A2.5 2.5 0 0 1 5.5 5h3.6l2.2 2.2h7.2A2.5 2.5 0 0 1 21 9.7v7.8a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5z"/><path d="M12 10.5v6M9 13.5h6"/>',
  upload: '<path d="M12 15.5V4M7.5 8.5L12 4l4.5 4.5"/><path d="M4 15v3.5A1.5 1.5 0 0 0 5.5 20h13a1.5 1.5 0 0 0 1.5-1.5V15"/>',
  download: '<path d="M12 4v11.5M7.5 11L12 15.5l4.5-4.5"/><path d="M4 15v3.5A1.5 1.5 0 0 0 5.5 20h13a1.5 1.5 0 0 0 1.5-1.5V15"/>',
  link: '<path d="M10 14a4.5 4.5 0 0 0 6.4 0l3-3a4.5 4.5 0 0 0-6.4-6.4l-1 1"/><path d="M14 10a4.5 4.5 0 0 0-6.4 0l-3 3a4.5 4.5 0 0 0 6.4 6.4l1-1"/>',
  search: '<circle cx="11" cy="11" r="6.5"/><path d="M16 16l4 4"/>',
  chevron: '<path d="M9.5 6l6 6-6 6"/>',
  more: '<circle cx="5.5" cy="12" r="1.6" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.6" fill="currentColor" stroke="none"/><circle cx="18.5" cy="12" r="1.6" fill="currentColor" stroke="none"/>',
  close: '<path d="M6 6l12 12M18 6L6 18"/>',
  chevronL: '<path d="M14.5 6l-6 6 6 6"/>',
  pin: '<path d="M9 4h6l-1 5 3 3v1.5H7V12l3-3z"/><path d="M12 13.5V20"/>',
  play: '<path d="M8 5.5v13l11-6.5z" fill="currentColor" stroke="none"/>',
  pause: '<rect x="6.5" y="5" width="4" height="14" rx="1.5" fill="currentColor" stroke="none"/><rect x="13.5" y="5" width="4" height="14" rx="1.5" fill="currentColor" stroke="none"/>',
  prev: '<rect x="5" y="5" width="2.6" height="14" rx="1.3" fill="currentColor" stroke="none"/><path d="M19 6.2v11.6L9.4 12z" fill="currentColor" stroke="currentColor" stroke-width="1.4"/>',
  next: '<rect x="16.4" y="5" width="2.6" height="14" rx="1.3" fill="currentColor" stroke="none"/><path d="M5 6.2v11.6L14.6 12z" fill="currentColor" stroke="currentColor" stroke-width="1.4"/>',
  expand: '<path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/>',
  shrink: '<path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5"/>',
  list: '<path d="M4 7h16M4 12h16M4 17h10"/>',
  chevronDown: '<path d="M6 9.5l6 6 6-6"/>',
  volume: '<path d="M4 9.5v5h3.5l4.5 4V5.5l-4.5 4z" fill="currentColor"/><path d="M15.8 9.2a4 4 0 0 1 0 5.6M18.4 6.7a7.6 7.6 0 0 1 0 10.6"/>',
  volumeMute: '<path d="M4 9.5v5h3.5l4.5 4V5.5l-4.5 4z" fill="currentColor"/><path d="M16 9.5l5 5M21 9.5l-5 5"/>',
};
function icon(name) {
  return `<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON_PATHS[name] || ""}</svg>`;
}

/* ---------- Helpers ---------- */
function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}
function toast(message, isError = false) {
  const t = $("toast");
  t.textContent = message;
  t.className = "toast show" + (isError ? " error" : "");
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { t.className = "toast" + (isError ? " error" : ""); }, isError ? 5000 : 3200);
}
function setBusy(button, busy, label = "Please wait…") {
  if (!button) return;
  if (busy) {
    if (button.dataset.label === undefined) button.dataset.label = button.innerHTML;
    button.disabled = true;
    button.textContent = label;
  } else {
    button.disabled = false;
    if (button.dataset.label !== undefined) {
      button.innerHTML = button.dataset.label;
      delete button.dataset.label;
    }
  }
}
function formatSize(bytes) {
  const n = Math.max(0, Number(bytes) || 0);
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = n / 1024, i = 0;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i++; }
  let s = v >= 100 ? String(Math.round(v)) : v.toFixed(1).replace(/\.0$/, "");
  if (Number(s) >= 1024 && i < units.length - 1) { s = "1"; i++; }
  return `${s} ${units[i]}`;
}
function formatDate(value) {
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
}
function plural(n, word) { return `${n} ${word}${n === 1 ? "" : "s"}`; }
function uid() {
  if (window.crypto && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40; b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
function storageSafeName(name) {
  const cleaned = name.replace(/[^\w.\-() ]+/g, "_").replace(/^[.\s]+/, "").trim();
  return (cleaned.length > 120 ? cleaned.slice(-120) : cleaned) || "file";
}
function isSetupError(error) {
  const text = `${error?.code || ""} ${error?.message || ""}`;
  return /42P01|42703|42501|42883|PGRST2\d\d|does not exist|permission denied|schema cache|owns_folder/i.test(text);
}
function showSetupBanner() {
  const b = $("setup-banner");
  b.textContent = "Your database needs a quick update (pinning, storage and faster previews). In Supabase, open SQL Editor, paste the included supabase-setup.sql, click Run, then refresh this page. Your existing files are safe.";
  b.classList.remove("hidden");
}

/* ---------- File types ---------- */
const KINDS = [
  ["image", ["jpg", "jpeg", "jpe", "jfif", "png", "apng", "gif", "webp", "svg", "heic", "heif", "bmp", "ico", "tif", "tiff", "avif"]],
  ["video", ["mp4", "mov", "avi", "mkv", "webm", "m4v", "ogv", "3gp"]],
  ["audio", ["mp3", "wav", "ogg", "oga", "opus", "m4a", "flac", "aac"]],
  ["pdf", ["pdf"]],
  ["archive", ["zip", "rar", "7z", "tar", "gz", "tgz", "bz2", "xz"]],
  ["doc", ["doc", "docx", "txt", "rtf", "md", "pages", "odt"]],
  ["sheet", ["xls", "xlsx", "csv", "numbers", "ods"]],
  ["slides", ["ppt", "pptx", "key", "odp"]],
  ["code", ["js", "mjs", "ts", "tsx", "jsx", "html", "htm", "css", "json", "py", "java", "c", "cpp", "h", "cs", "go", "rb", "php", "sh", "xml", "yml", "yaml"]],
];
function fileKind(name) {
  const i = name.lastIndexOf(".");
  const ext = i > 0 ? name.slice(i + 1).toLowerCase() : "";
  for (const [kind, list] of KINDS) if (list.includes(ext)) return { kind, ext };
  return { kind: "other", ext };
}

/* ---------- File-type logos (shown until a real preview exists, and for files that have none) ---------- */
const LOGO_COLORS = {
  txt: "#7d7d85", md: "#6e6e73", rtf: "#2f6fde", doc: "#2f6fde", docx: "#2f6fde", odt: "#2f6fde", pages: "#f08a24",
  csv: "#18915a", xls: "#18915a", xlsx: "#18915a", ods: "#18915a", numbers: "#18915a",
  ppt: "#e2711d", pptx: "#e2711d", key: "#2f80ed", odp: "#e2711d",
  pdf: "#e5484d", zip: "#c9892f", rar: "#8b5cf6", "7z": "#0ea5a4", tar: "#a0712b", gz: "#a0712b", tgz: "#a0712b", bz2: "#a0712b", xz: "#a0712b",
  html: "#e44d26", htm: "#e44d26", xml: "#d9822b", css: "#2965f1", js: "#c99a06", mjs: "#c99a06", jsx: "#c99a06", ts: "#3178c6", tsx: "#3178c6", json: "#5b8def",
  py: "#3776ab", sh: "#4b5563",
};
const LOGO_KIND_COLORS = { image: "#1f9d55", video: "#e0435c", audio: "#d6409f", pdf: "#e5484d", archive: "#a0712b", doc: "#2f6fde", sheet: "#18915a", slides: "#e2711d", code: "#7c5ce0", other: "#8e8e93" };
const GL = {
  lines: '<path class="gl" d="M16 31h32M16 38h32M16 45h20"/>',
  doc: '<path class="gl-fill" d="M16 29h18v4H16z"/><path class="gl" d="M16 40h32M16 47h22"/>',
  sheet: '<rect class="gl" x="15" y="28" width="34" height="24" rx="3"/><path class="gl" d="M15 36h34M15 44h34M26.3 28v24M37.6 28v24"/>',
  slides: '<rect class="gl" x="15" y="27" width="34" height="22" rx="3"/><circle class="gl" cx="32" cy="38" r="6"/><path class="gl-fill" d="M32 38v-6a6 6 0 0 1 6 6z"/><path class="gl" d="M32 49v4M26 53h12"/>',
  pdf: '<path class="gl-fill" d="M16 29h12v4H16z"/><path class="gl" d="M16 40h32M16 47h32"/>',
  zip: '<path class="gl" d="M32 8v28" stroke-dasharray="3.4 3.4"/><rect class="gl" x="27.5" y="36" width="9" height="13" rx="3"/><circle class="gl-fill" cx="32" cy="43" r="1.8"/>',
  box: '<path class="gl" d="M17 32h30v20a3 3 0 0 1-3 3H20a3 3 0 0 1-3-3z"/><path class="gl" d="M14 32h36v-6H14zM27 40h10"/>',
  html: '<path class="gl" d="M26 30l-9 9 9 9M38 30l9 9-9 9M35 28l-6 22"/>',
  css: '<path class="gl" d="M28 28l-3 22M39 28l-3 22M19 35h28M17 43h28"/>',
  braces: '<path class="gl" d="M26 28c-4 0-5 2-5 5v3c0 2-2 3-4 3 2 0 4 1 4 3v3c0 3 1 5 5 5M38 28c4 0 5 2 5 5v3c0 2 2 3 4 3-2 0-4 1-4 3v3c0 3-1 5-5 5"/>',
  term: '<path class="gl" d="M19 31l9 8-9 8M32 48h15"/>',
  md: '<path class="gl" d="M17 48V30l8 9 8-9v18M43 30v14M38 40l5 6 5-6"/>',
  audio: '<path class="gl" d="M28 48V29l15-4v19"/><circle class="gl-fill" cx="23.5" cy="48" r="4.5"/><circle class="gl-fill" cx="38.5" cy="44" r="4.5"/>',
  video: '<rect class="gl" x="15" y="27" width="34" height="24" rx="4"/><path class="gl-fill" d="M28 33v12l11-6z"/>',
  image: '<rect class="gl" x="15" y="27" width="34" height="25" rx="4"/><circle class="gl-fill" cx="25" cy="35" r="3"/><path class="gl" d="M15 48l10-8 8 6 6-5 10 8"/>',
  other: '<path class="gl" opacity=".55" d="M18 33h28M18 40h28M18 47h16"/>',
};
function logoGlyph(kind, ext) {
  switch (ext) {
    case "txt": case "rtf": return GL.lines;
    case "md": return GL.md;
    case "zip": return GL.zip;
    case "html": case "htm": case "xml": return GL.html;
    case "css": return GL.css;
    case "json": case "js": case "mjs": case "jsx": case "ts": case "tsx": return GL.braces;
    default:
  }
  switch (kind) {
    case "doc": return GL.doc;
    case "sheet": return GL.sheet;
    case "slides": return GL.slides;
    case "pdf": return GL.pdf;
    case "archive": return GL.box;
    case "code": return GL.term;
    case "audio": return GL.audio;
    case "video": return GL.video;
    case "image": return GL.image;
    default: return GL.other;
  }
}
function fileLogo(kind, ext) {
  const color = LOGO_COLORS[ext] || LOGO_KIND_COLORS[kind] || LOGO_KIND_COLORS.other;
  const label = (ext || "file").slice(0, 4).toUpperCase().replace(/[^A-Z0-9]/g, "") || "FILE";
  return `<svg class="logo" viewBox="0 0 64 80" style="--k:${color}" aria-hidden="true"><path class="pg" d="M12 4h26l20 20v46a6 6 0 0 1-6 6H12a6 6 0 0 1-6-6V10a6 6 0 0 1 6-6z"/><path class="fold" d="M38 4v14a6 6 0 0 0 6 6h14z"/>${logoGlyph(kind, ext)}<rect class="tag" x="12" y="58" width="40" height="13" rx="6.5"/><text class="tag-t" x="32" y="67.6" text-anchor="middle">${label}</text></svg>`;
}

/* ---------- Folder helpers ---------- */
const folderById = (id) => (id ? state.folders.find((f) => f.id === id) || null : null);
const childFolders = (parentId) => state.folders.filter((f) => (f.parent_id || null) === (parentId || null));
const filesIn = (folderId) => state.files.filter((f) => (f.folder_id || null) === (folderId || null));
const usedBytes = () => state.files.reduce((n, f) => n + (Number(f.size) || 0), 0);
function folderPath(id) {
  const path = [];
  const seen = new Set();
  let cur = folderById(id);
  while (cur && !seen.has(cur.id)) {
    seen.add(cur.id);
    path.unshift(cur);
    cur = folderById(cur.parent_id);
  }
  return path;
}
function pathLabel(id) { return id ? folderPath(id).map((f) => f.name).join(" / ") || "All files" : "All files"; }
function descendantIds(id) {
  const out = new Set([id]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const f of state.folders) {
      if (f.parent_id && out.has(f.parent_id) && !out.has(f.id)) { out.add(f.id); grew = true; }
    }
  }
  return out;
}

/* ---------- Theme ---------- */
function currentTheme() { return document.documentElement.getAttribute("data-theme") === "dark" ? "dark" : "light"; }
function applyTheme(theme) {
  document.documentElement.setAttribute("data-theme", theme);
  const dark = theme === "dark";
  document.querySelectorAll(".theme-toggle").forEach((b) => {
    b.innerHTML = icon(dark ? "sun" : "moon");
    const label = dark ? "Switch to light mode" : "Switch to dark mode";
    b.setAttribute("aria-label", label);
    b.title = label;
  });
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.content = dark ? "#161618" : "#f5f5f7";
}
function toggleTheme() {
  const next = currentTheme() === "dark" ? "light" : "dark";
  try { localStorage.setItem("cloud-theme", next); } catch { /* private mode */ }
  document.documentElement.classList.add("theme-anim");
  clearTimeout(toggleTheme.timer);
  toggleTheme.timer = setTimeout(() => document.documentElement.classList.remove("theme-anim"), 450);
  applyTheme(next);
}

/* ---------- Screens ---------- */
function hideBoot() { $("boot").classList.add("hidden"); }
function closeAllDialogs() { document.querySelectorAll("dialog[open]").forEach((d) => d.close("cancel")); }
function showAuth() {
  hideBoot();
  closeMenu();
  closeAllDialogs();
  state.user = null;
  state.files = [];
  state.folders = [];
  state.folderId = null;
  state.libraryReady = false;
  state.loadToken++;
  urlCache.clear();
  resetThumbCaches();
  Player.reset();
  closeViewer(true);
  $("library").replaceChildren();
  $("setup-banner").classList.add("hidden");
  $("app-screen").classList.add("hidden");
  $("auth-screen").classList.remove("hidden");
}
function showApp(user) {
  hideBoot();
  const sameUser = state.user && state.user.id === user.id;
  state.user = user;
  $("user-email").textContent = user.email || "";
  $("auth-screen").classList.add("hidden");
  $("app-screen").classList.remove("hidden");
  if (!sameUser) {
    state.folderId = null;
    $("search").value = "";
    loadLibrary();
  }
}

/* ---------- Auth ---------- */
function setAuthMode(mode) {
  state.authMode = mode;
  document.querySelector(".auth-tabs").dataset.mode = mode;
  const login = mode === "login";
  $("login-tab").classList.toggle("active", login);
  $("signup-tab").classList.toggle("active", !login);
  $("login-tab").setAttribute("aria-selected", String(login));
  $("signup-tab").setAttribute("aria-selected", String(!login));
  $("auth-submit").innerHTML = login ? 'Continue <span aria-hidden="true">→</span>' : 'Create account <span aria-hidden="true">→</span>';
  $("password").autocomplete = login ? "current-password" : "new-password";
  $("forgot-btn").classList.toggle("hidden", !login);
  $("auth-hint").textContent = login ? "Welcome back. Your files are waiting." : "Use an email you can verify. Passwords need at least 8 characters.";
}
function friendlyAuthError(error) {
  const msg = error?.message || "Something went wrong. Please try again.";
  if (/invalid login credentials/i.test(msg)) return "That email and password don't match.";
  if (/email not confirmed/i.test(msg)) return "Please confirm your email first — check your inbox.";
  if (/already registered|already exists/i.test(msg)) return "An account with that email already exists. Try logging in.";
  if (/rate limit/i.test(msg)) return "Too many attempts. Please wait a minute and try again.";
  return msg;
}
async function handleAuthSubmit(e) {
  e.preventDefault();
  if (!state.db) return;
  const email = $("email").value.trim();
  const password = $("password").value;
  if (!email || !$("email").checkValidity()) { toast("Enter a valid email address.", true); $("email").focus(); return; }
  if (password.length < 8) { toast("Passwords need at least 8 characters.", true); $("password").focus(); return; }
  const btn = $("auth-submit");
  setBusy(btn, true);
  let result;
  try {
    result = state.authMode === "signup"
      ? await state.db.auth.signUp({ email, password, options: { emailRedirectTo: `${location.origin}/` } })
      : await state.db.auth.signInWithPassword({ email, password });
  } catch (err) {
    result = { error: err };
  }
  setBusy(btn, false);
  if (result.error) { toast(friendlyAuthError(result.error), true); return; }
  const ids = result.data?.user?.identities;
  if (state.authMode === "signup" && Array.isArray(ids) && ids.length === 0) { toast("An account with that email already exists. Try logging in.", true); return; }
  if (state.authMode === "signup" && !result.data?.session) {
    toast("Account created. Check your inbox to confirm your email, then log in.");
    $("password").value = "";
    setAuthMode("login");
  }
  // A successful sign-in is picked up by onAuthStateChange.
}
async function handleForgotPassword() {
  if (!state.db) return;
  const email = $("email").value.trim();
  if (!email || !$("email").checkValidity()) { toast("Type your email address above first.", true); $("email").focus(); return; }
  const btn = $("forgot-btn");
  setBusy(btn, true, "Sending…");
  const { error } = await state.db.auth.resetPasswordForEmail(email, { redirectTo: `${location.origin}/` });
  setBusy(btn, false);
  if (error) { toast(friendlyAuthError(error), true); return; }
  toast("If an account exists for that email, a reset link is on its way.");
}
function openPasswordDialog() {
  const d = $("password-dialog");
  if (d.open) return;
  $("password-new").value = "";
  $("password-error").textContent = "";
  d.showModal();
}
async function handlePasswordSubmit(e) {
  e.preventDefault();
  const pw = $("password-new").value;
  if (pw.length < 8) { $("password-error").textContent = "Use at least 8 characters."; return; }
  const btn = $("password-submit");
  setBusy(btn, true, "Saving…");
  const { error } = await state.db.auth.updateUser({ password: pw });
  setBusy(btn, false);
  if (error) { $("password-error").textContent = friendlyAuthError(error); return; }
  closeDialog($("password-dialog"), "ok");
  toast("Password updated.");
}
async function handleSignOut() {
  if (state.activeUploads > 0) {
    const ok = await askConfirm({ eyebrow: "UPLOADS IN PROGRESS", title: "Sign out now?", message: "Files that haven't finished uploading will be cancelled.", confirmLabel: "Sign out" });
    if (!ok) return;
  }
  const { error } = await state.db.auth.signOut();
  if (error) toast(error.message, true);
  else showAuth();
}

/* ---------- Loading data ---------- */
async function fetchAll(table, columns) {
  const rows = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await state.db
      .from(table)
      .select(columns)
      .order("created_at", { ascending: false })
      .order("id", { ascending: true })
      .range(from, from + PAGE_SIZE - 1);
    if (error) throw error;
    rows.push(...(data || []));
    if (!data || data.length < PAGE_SIZE) break;
  }
  return rows;
}
async function loadLibrary({ quiet = false } = {}) {
  if (!state.user) return;
  const token = ++state.loadToken;
  if (!quiet) {
    state.libraryReady = false;
    $("loading").classList.remove("hidden");
    $("empty-state").classList.add("hidden");
    $("library").replaceChildren();
  }
  try {
    let folders, files, pins = true, thumbs = true;
    try {
      [folders, files] = await Promise.all([
        fetchAll("folders", FOLDER_COLUMNS + ",is_pinned"),
        fetchAll("user_files", FILE_COLUMNS + ",is_pinned,provider,thumb_path"),
      ]);
    } catch (e) {
      if (!isSetupError(e)) throw e;
      // Database not fully updated yet: keep the site working with whatever is available.
      thumbs = false;
      try {
        [folders, files] = await Promise.all([
          fetchAll("folders", FOLDER_COLUMNS + ",is_pinned"),
          fetchAll("user_files", FILE_COLUMNS + ",is_pinned,provider"),
        ]);
      } catch (e2) {
        if (!isSetupError(e2)) throw e2;
        pins = false;
        [folders, files] = await Promise.all([fetchAll("folders", FOLDER_COLUMNS), fetchAll("user_files", FILE_COLUMNS)]);
      }
    }
    if (token !== state.loadToken) return;
    state.folders = folders;
    state.files = files;
    state.hasPins = pins;
    state.hasThumbs = pins && thumbs;
    state.libraryReady = true;
    state.animateNext = true;
    if (pins && thumbs) $("setup-banner").classList.add("hidden"); else showSetupBanner();
    if (state.folderId && !folderById(state.folderId)) state.folderId = null;
  } catch (error) {
    if (token !== state.loadToken) return;
    if (isSetupError(error)) showSetupBanner();
    else toast(`Couldn't load your files: ${error.message || error}`, true);
  } finally {
    if (token === state.loadToken) $("loading").classList.add("hidden");
  }
  if (token === state.loadToken) renderLibrary();
}

/* ---------- Rendering ---------- */
function renderStorage() {
  const used = usedBytes();
  const STORAGE_LIMIT = storageLimit();
  const pct = STORAGE_LIMIT > 0 ? (used / STORAGE_LIMIT) * 100 : 0;
  const shown = Math.min(100, pct);
  $("storage-used").textContent = formatSize(used);
  $("storage-limit").textContent = formatSize(STORAGE_LIMIT);
  $("storage-fill").style.width = `${used > 0 ? Math.max(shown, 0.8) : 0}%`;
  $("storage-meter").setAttribute("aria-valuenow", String(Math.round(shown)));
  const card = $("storage-card");
  card.classList.toggle("is-warning", pct >= 80 && pct < 95);
  card.classList.toggle("is-full", pct >= 95);
  const pctText = used > 0 && pct < 1 ? "Less than 1%" : `${Math.round(pct)}%`;
  const remaining = Math.max(0, STORAGE_LIMIT - used);
  $("storage-caption").textContent = pct >= 100
    ? "Storage full — delete some files to make room."
    : `${pctText} used · ${formatSize(remaining)} available`;
  $("storage-counts").textContent = `${plural(state.files.length, "file")} · ${plural(state.folders.length, "folder")}`;
}
function renderBreadcrumbs(searching) {
  const nav = $("breadcrumbs");
  nav.replaceChildren();
  // At the top level the heading already says "All files", so no breadcrumb is needed.
  nav.classList.toggle("is-empty", !state.folderId && !searching);
  if (!state.folderId && !searching) return;
  const crumbs = [{ id: null, name: "All files" }, ...folderPath(state.folderId)];
  crumbs.forEach((c, i) => {
    if (i > 0) {
      const sep = el("span", "crumb-sep");
      sep.innerHTML = icon("chevron");
      nav.append(sep);
    }
    const isCurrent = i === crumbs.length - 1 && !searching;
    const b = el("button", "crumb", c.name);
    b.type = "button";
    b.title = c.name;
    if (isCurrent) { b.disabled = true; b.setAttribute("aria-current", "page"); }
    else b.addEventListener("click", () => openFolder(c.id));
    nav.append(b);
  });
}
function sortItems(items, sort, isFolder) {
  const byName = (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });
  const time = (x) => new Date(x.created_at).getTime() || 0;
  return [...items].sort((a, b) => {
    switch (sort) {
      case "oldest": return time(a) - time(b) || byName(a, b);
      case "name": return byName(a, b);
      case "size": return isFolder ? byName(a, b) : (Number(b.size) - Number(a.size)) || byName(a, b);
      default: return time(b) - time(a) || byName(a, b);
    }
  });
}
function renderLibrary() {
  if (!state.user) return;
  const raw = $("search").value.trim();
  const query = raw.toLowerCase();
  const searching = query.length > 0;
  const current = folderById(state.folderId);

  renderStorage();
  renderBreadcrumbs(searching);
  $("view-title").textContent = searching ? "Search results" : current ? current.name : "All files";
  $("drop-target").textContent = `into ${current ? current.name : "All files"}`;

  const grid = $("library");
  grid.replaceChildren();
  state.viewList = [];
  state.audioList = [];
  const empty = $("empty-state");
  if (!state.libraryReady) { empty.classList.add("hidden"); return; }
  const animate = state.animateNext;
  state.animateNext = false;

  const sort = $("sort").value;
  let folders, files;
  if (searching) {
    folders = state.folders.filter((f) => f.name.toLowerCase().includes(query));
    files = state.files.filter((f) => f.name.toLowerCase().includes(query));
  } else {
    folders = childFolders(state.folderId);
    files = filesIn(state.folderId);
  }
  folders = sortItems(folders, sort, true);
  files = sortItems(files, sort, false);

  if (!folders.length && !files.length) {
    empty.classList.remove("hidden");
    const btn = $("empty-upload");
    if (searching) {
      $("empty-title").textContent = "No results.";
      $("empty-text").textContent = `Nothing matches “${raw}”.`;
      btn.classList.add("hidden");
    } else if (!state.files.length && !state.folders.length) {
      $("empty-title").textContent = "A fresh start.";
      $("empty-text").textContent = "Your library is ready. Drop files here or choose some to upload.";
      btn.classList.remove("hidden");
    } else {
      $("empty-title").textContent = "This folder is empty.";
      $("empty-text").textContent = "Drop files here, or upload something new.";
      btn.classList.remove("hidden");
    }
    return;
  }
  empty.classList.add("hidden");
  const pinnedF = folders.filter((f) => f.is_pinned), pinnedI = files.filter((f) => f.is_pinned);
  const groups = pinnedF.length + pinnedI.length
    ? [["Pinned", pinnedF, pinnedI], ["Everything else", folders.filter((f) => !f.is_pinned), files.filter((f) => !f.is_pinned)]]
    : [[null, folders, files]];
  const frag = document.createDocumentFragment();
  let n = 0;
  for (const [title, fs, is] of groups) {
    if (!fs.length && !is.length) continue;
    const group = el("section", "group");
    if (title) {
      const t = el("h3", "group-title");
      if (title === "Pinned") t.insertAdjacentHTML("afterbegin", icon("pin"));
      t.append(title);
      group.append(t);
    }
    for (const [cls, items, make] of [["folder-grid", fs, folderCard], ["file-grid", is, fileCard]]) {
      if (!items.length) continue;
      const g = el("div", cls);
      for (const x of items) g.append(make(x, searching, n++, animate));
      group.append(g);
    }
    frag.append(group);
  }
  grid.append(frag);
}
function menuButton(label, getItems) {
  const b = el("button", "icon-btn more-btn");
  b.type = "button";
  b.innerHTML = icon("more");
  b.setAttribute("aria-label", label);
  b.setAttribute("aria-haspopup", "menu");
  b.setAttribute("aria-expanded", "false");
  b.addEventListener("click", (e) => { e.stopPropagation(); toggleMenu(b, getItems()); });
  return b;
}
function pinBadge() {
  const b = el("span", "pin-badge");
  b.title = "Pinned";
  b.innerHTML = icon("pin");
  return b;
}
function prepCard(card, id, n, animate) {
  card.dataset.id = id;
  if (state.fresh.has(id)) { state.fresh.delete(id); card.classList.add("pop"); }
  else if (animate) { card.style.setProperty("--i", String(n % 8)); reveal(card); }
}
function folderCard(folder, searching, n, animate) {
  const card = el("article", "card folder-card");
  const open = el("button", "card-main");
  open.type = "button";
  open.setAttribute("aria-label", `Open folder ${folder.name}`);
  const tile = el("span", "tile folder-tile");
  tile.innerHTML = icon("folder");
  const text = el("span", "card-text");
  const name = el("span", "card-name", folder.name);
  name.title = folder.name;
  const count = childFolders(folder.id).length + filesIn(folder.id).length;
  text.append(name, el("span", "card-meta", plural(count, "item")));
  if (searching) text.append(el("span", "card-location", `in ${pathLabel(folder.parent_id)}`));
  open.append(tile, text);
  open.addEventListener("click", () => openFolder(folder.id));
  const more = menuButton(`More options for ${folder.name}`, () => [
    { label: "Open", action: () => openFolder(folder.id) },
    { label: folder.is_pinned ? "Unpin" : "Pin to top", action: () => togglePin("folder", folder) },
    { label: "Rename", action: () => renameFolder(folder) },
    "sep",
    { label: "Delete folder", danger: true, action: () => deleteFolder(folder) },
  ]);
  card.append(open, more);
  if (folder.is_pinned) card.append(pinBadge());
  prepCard(card, folder.id, n, animate);
  return card;
}
function fileCard(file, searching, n, animate) {
  const card = el("article", "card file-card");
  const { kind, ext } = fileKind(file.name);
  const main = el("button", "card-main");
  main.type = "button";
  main.setAttribute("aria-label", `${kind === "audio" ? "Play" : "Open"} ${file.name}`);
  const thumb = el("span", "thumb");
  thumb.dataset.kind = kind;
  const logo = el("span", "logo-wrap");
  logo.innerHTML = fileLogo(kind, ext);
  thumb.append(logo);
  if (kind === "video" || kind === "audio") {
    const pb = el("span", "play-badge");
    pb.innerHTML = icon("play");
    thumb.append(pb);
    if (kind === "video") thumb.append(el("span", "duration hidden"));
  }
  if (THUMB_KINDS.has(kind)) { thumb.__file = file; observeThumb(thumb); }
  const info = el("span", "card-info");
  const name = el("span", "card-name", file.name);
  name.title = file.name;
  info.append(name, el("span", "card-meta", `${formatSize(file.size)} · ${formatDate(file.created_at)}`));
  if (searching) info.append(el("span", "card-location", `in ${pathLabel(file.folder_id)}`));
  main.append(thumb, info);
  if (kind === "audio") state.audioList.push(file); else state.viewList.push(file);
  main.addEventListener("click", () => openFile(file));
  card.append(main);
  const actions = el("div", "file-actions");
  const dl = el("button");
  dl.type = "button";
  dl.innerHTML = `${icon("download")}<span>Download</span>`;
  dl.addEventListener("click", () => downloadFile(file));
  const sh = el("button");
  sh.type = "button";
  sh.innerHTML = `${icon("link")}<span>Share</span>`;
  sh.addEventListener("click", () => openShare(file));
  actions.append(dl, sh);
  card.append(actions);
  card.append(menuButton(`More options for ${file.name}`, () => [
    { label: kind === "audio" ? "Play" : kind === "image" || kind === "video" || kind === "pdf" ? "Preview" : "Open", action: () => openFile(file) },
    { label: "Download", action: () => downloadFile(file) },
    { label: "Share link…", action: () => openShare(file) },
    "sep",
    { label: file.is_pinned ? "Unpin" : "Pin to top", action: () => togglePin("file", file) },
    { label: "Rename…", action: () => renameFile(file) },
    { label: "Move to…", action: () => moveFile(file) },
    "sep",
    { label: "Delete", danger: true, action: () => deleteFile(file) },
  ]));
  if (file.is_pinned) card.append(pinBadge());
  prepCard(card, file.id, n, animate);
  return card;
}
function openFile(file) {
  if (fileKind(file.name).kind === "audio") Player.open(file, state.audioList);
  else openViewer(file);
}
function openFolder(id) {
  state.folderId = id && folderById(id) ? id : null;
  $("search").value = "";
  closeMenu();
  state.animateNext = true;
  renderLibrary();
}

/* ---------- Context menu ---------- */
let menuAnchor = null;
function toggleMenu(anchor, items) {
  if (menuAnchor === anchor) { closeMenu(); return; }
  openMenu(anchor, items);
}
function openMenu(anchor, items) {
  closeMenu();
  const menu = $("menu");
  menu.replaceChildren();
  for (const item of items) {
    if (item === "sep") { menu.append(el("div", "menu-sep")); continue; }
    const b = el("button", "menu-item" + (item.danger ? " danger" : ""), item.label);
    b.type = "button";
    b.setAttribute("role", "menuitem");
    b.addEventListener("click", () => { closeMenu(); item.action(); });
    menu.append(b);
  }
  menu.classList.remove("hidden");
  const r = anchor.getBoundingClientRect();
  const mw = menu.offsetWidth, mh = menu.offsetHeight;
  const left = Math.max(8, Math.min(r.right - mw, window.innerWidth - mw - 8));
  let top = r.bottom + 6;
  if (top + mh > window.innerHeight - 8) top = Math.max(8, r.top - mh - 6);
  menu.style.left = `${left}px`;
  menu.style.top = `${top}px`;
  menu.style.transformOrigin = `${Math.round(r.left + r.width / 2 - left)}px ${top < r.top ? "100%" : "0"}`;
  menuAnchor = anchor;
  anchor.setAttribute("aria-expanded", "true");
  menu.querySelector(".menu-item")?.focus({ preventScroll: true });
}
function closeMenu() {
  const menu = $("menu");
  if (!menu || menu.classList.contains("hidden")) { menuAnchor = null; return; }
  menu.classList.add("hidden");
  if (menuAnchor) menuAnchor.setAttribute("aria-expanded", "false");
  menuAnchor = null;
}

/* ---------- Dialog helpers ---------- */
function runDialog(dialog, afterOpen) {
  return new Promise((resolve) => {
    dialog.returnValue = "";
    const done = () => { dialog.removeEventListener("close", done); resolve(dialog.returnValue); };
    dialog.addEventListener("close", done);
    dialog.showModal();
    if (afterOpen) afterOpen();
  });
}
async function askConfirm({ eyebrow = "ARE YOU SURE?", title, message, confirmLabel = "Delete", danger = true }) {
  $("confirm-eyebrow").textContent = eyebrow;
  $("confirm-title").textContent = title;
  $("confirm-message").textContent = message;
  const ok = $("confirm-ok");
  ok.textContent = confirmLabel;
  ok.className = danger ? "danger-btn" : "primary-btn";
  return (await runDialog($("confirm-dialog"))) === "ok";
}
let nameValidator = () => "";
async function askName({ eyebrow, title, label, value = "", submit = "Save", maxLength = MAX_FILE_NAME, validate, selectStem = false }) {
  $("name-eyebrow").textContent = eyebrow;
  $("name-title").textContent = title;
  $("name-label").textContent = label;
  $("name-submit").textContent = submit;
  $("name-error").textContent = "";
  const input = $("name-input");
  input.maxLength = maxLength;
  input.value = value;
  nameValidator = validate || (() => "");
  const result = await runDialog($("name-dialog"), () => {
    input.focus();
    const dot = value.lastIndexOf(".");
    input.setSelectionRange(0, selectStem && dot > 0 ? dot : value.length);
  });
  return result === "ok" ? input.value.trim() : null;
}

/* ---------- Folder actions ---------- */
function validateFolderName(raw, parentId, selfId) {
  const v = raw.trim();
  if (!v) return "Please enter a name.";
  if (v.length > MAX_FOLDER_NAME) return `Keep it under ${MAX_FOLDER_NAME} characters.`;
  if (/[\/\\]/.test(v)) return "Folder names can't contain / or \\.";
  const clash = childFolders(parentId).some((f) => f.id !== selfId && f.name.toLowerCase() === v.toLowerCase());
  if (clash) return "A folder with that name already exists here.";
  return "";
}
async function createFolder() {
  if (!state.libraryReady) { toast("Your library is still loading.", true); return; }
  const parentId = state.folderId;
  const name = await askName({
    eyebrow: "NEW FOLDER",
    title: "Name your folder.",
    label: "Folder name",
    submit: "Create folder",
    maxLength: MAX_FOLDER_NAME,
    validate: (v) => validateFolderName(v, parentId, null),
  });
  if (name == null) return;
  const { data, error } = await state.db
    .from("folders")
    .insert({ user_id: state.user.id, parent_id: parentId, name })
    .select(FOLDER_COLUMNS)
    .single();
  if (error) {
    if (isSetupError(error)) showSetupBanner();
    toast(`Couldn't create the folder: ${error.message}`, true);
    return;
  }
  state.folders.push(data);
  state.fresh.add(data.id);
  renderLibrary();
  toast(`“${name}” created.`);
}
async function renameFolder(folder) {
  const name = await askName({
    eyebrow: "RENAME FOLDER",
    title: "Rename folder.",
    label: "Folder name",
    value: folder.name,
    submit: "Rename",
    maxLength: MAX_FOLDER_NAME,
    validate: (v) => validateFolderName(v, folder.parent_id || null, folder.id),
  });
  if (name == null || name === folder.name) return;
  const { error } = await state.db.from("folders").update({ name }).eq("id", folder.id);
  if (error) { toast(`Couldn't rename: ${error.message}`, true); return; }
  const local = folderById(folder.id);
  if (local) local.name = name;
  renderLibrary();
  toast("Folder renamed.");
}
async function deleteFolder(folder) {
  const ids = descendantIds(folder.id);
  const inside = state.files.filter((f) => f.folder_id && ids.has(f.folder_id));
  const subfolders = ids.size - 1;
  const parts = [];
  if (subfolders) parts.push(plural(subfolders, "folder"));
  if (inside.length) parts.push(plural(inside.length, "file"));
  const message = parts.length
    ? `“${folder.name}” and everything in it (${parts.join(" and ")}) will be permanently deleted.`
    : `The empty folder “${folder.name}” will be deleted.`;
  const ok = await askConfirm({ eyebrow: "DELETE FOLDER", title: "Delete this folder?", message, confirmLabel: "Delete folder" });
  if (!ok) return;

  if (inside.length) toast(`Deleting ${plural(inside.length, "file")}…`);
  const removalError = await removeObjects(inside);
  if (removalError) {
    toast(`Couldn't delete the files inside: ${removalError}`, true);
    await loadLibrary({ quiet: true });
    return;
  }
  // Removing the folder also removes its subfolders and file records (ON DELETE CASCADE).
  const { error } = await state.db.from("folders").delete().eq("id", folder.id);
  if (error) {
    toast(`Couldn't delete the folder: ${error.message}`, true);
    await loadLibrary({ quiet: true });
    return;
  }
  if (state.folderId && ids.has(state.folderId)) state.folderId = folder.parent_id || null;
  state.folders = state.folders.filter((f) => !ids.has(f.id));
  state.files = state.files.filter((f) => !(f.folder_id && ids.has(f.folder_id)));
  renderLibrary();
  toast("Folder deleted.");
}

/* ---------- File actions ---------- */
async function downloadFile(file) {
  let link;
  try { link = await downloadUrl(file, 60); } catch (e) { toast(`Download failed: ${e.message || e}`, true); return; }
  let objectUrl = null;
  if (isB2(file)) {
    // Backblaze may ignore the filename hint on the link, so save the bytes under the real name.
    try {
      toast("Preparing your download…");
      const res = await fetch(link);
      if (!res.ok) throw new Error(`error ${res.status}`);
      objectUrl = URL.createObjectURL(await res.blob());
    } catch (e) { toast(`Download failed: ${e.message || e}`, true); return; }
  }
  const a = document.createElement("a");
  a.href = objectUrl || link;
  if (objectUrl) a.download = file.name;
  a.rel = "noopener";
  document.body.append(a);
  a.click();
  a.remove();
  if (objectUrl) setTimeout(() => URL.revokeObjectURL(objectUrl), 60000);
}
async function renameFile(file) {
  const name = await askName({
    eyebrow: "RENAME FILE",
    title: "Rename file.",
    label: "File name",
    value: file.name,
    submit: "Rename",
    maxLength: MAX_FILE_NAME,
    selectStem: true,
    validate: (v) => (!v.trim() ? "Please enter a name." : v.trim().length > MAX_FILE_NAME ? `Keep it under ${MAX_FILE_NAME} characters.` : ""),
  });
  if (name == null || name === file.name) return;
  const { error } = await state.db.from("user_files").update({ name }).eq("id", file.id);
  if (error) {
    if (isSetupError(error)) showSetupBanner();
    toast(`Couldn't rename: ${error.message}`, true);
    return;
  }
  const local = state.files.find((f) => f.id === file.id);
  if (local) local.name = name;
  renderLibrary();
  toast("File renamed.");
}
async function moveFile(file) {
  if (!state.folders.length) { toast("Create a folder first, then you can move files into it."); return; }
  const select = $("move-select");
  select.replaceChildren();
  const top = el("option", null, "All files (top level)");
  top.value = "";
  select.append(top);
  const options = state.folders
    .map((f) => ({ id: f.id, label: pathLabel(f.id) }))
    .sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true, sensitivity: "base" }));
  for (const o of options) {
    const opt = el("option", null, o.label);
    opt.value = o.id;
    select.append(opt);
  }
  select.value = file.folder_id || "";
  $("move-description").textContent = `Choose where “${file.name}” should live.`;
  const result = await runDialog($("move-dialog"), () => select.focus());
  if (result !== "ok") return;
  const target = select.value || null;
  if (target === (file.folder_id || null)) return;
  const { error } = await state.db.from("user_files").update({ folder_id: target }).eq("id", file.id);
  if (error) {
    if (isSetupError(error)) showSetupBanner();
    toast(`Couldn't move the file: ${error.message}`, true);
    return;
  }
  const local = state.files.find((f) => f.id === file.id);
  if (local) local.folder_id = target;
  renderLibrary();
  toast(`Moved to ${pathLabel(target)}.`);
}
async function deleteFile(file) {
  const ok = await askConfirm({ eyebrow: "DELETE FILE", title: "Delete this file?", message: `“${file.name}” will be permanently deleted from your cloud.`, confirmLabel: "Delete file" });
  if (!ok) return;
  const removalError = await removeObjects([file]);
  if (removalError) { toast(`Delete failed: ${removalError}`, true); return; }
  const { error: rowError } = await state.db.from("user_files").delete().eq("id", file.id);
  if (rowError) {
    toast(`The file was removed, but its record couldn't be cleaned up: ${rowError.message}`, true);
    await loadLibrary({ quiet: true });
    return;
  }
  state.files = state.files.filter((f) => f.id !== file.id);
  renderLibrary();
  toast("File deleted.");
}

/* ---------- Sharing ---------- */
function resetShareResult() {
  $("share-result").classList.add("hidden");
  $("create-share").classList.remove("hidden");
  $("share-url").value = "";
}
function openShare(file) {
  state.shareFile = file;
  $("share-description").textContent = `Create a private download link for “${file.name}”.`;
  resetShareResult();
  $("share-dialog").showModal();
}
async function createShareLink() {
  const file = state.shareFile;
  if (!file) return;
  const seconds = Number($("share-expiry").value) || 604800;
  const btn = $("create-share");
  setBusy(btn, true, "Creating…");
  let link = "", failure = null;
  try { link = await downloadUrl(file, seconds); } catch (e) { failure = e; }
  setBusy(btn, false);
  if (failure) { toast(`Couldn't create the link: ${failure.message || failure}`, true); return; }
  $("share-url").value = link;
  $("share-result").classList.remove("hidden");
  btn.classList.add("hidden");
  $("native-share").classList.toggle("hidden", typeof navigator.share !== "function");
}
async function copyShareLink() {
  const input = $("share-url");
  try {
    await navigator.clipboard.writeText(input.value);
  } catch {
    input.select();
    document.execCommand("copy");
  }
  toast("Link copied.");
}

/* ---------- Uploads ---------- */
function putObject(path, file, onProgress) {
  return new Promise(async (resolve, reject) => {
    let session;
    try {
      ({ data: { session } } = await state.db.auth.getSession());
    } catch (err) {
      reject(err);
      return;
    }
    if (!session) { reject(new Error("Your session expired. Please sign in again.")); return; }
    const encoded = path.split("/").map(encodeURIComponent).join("/");
    const xhr = new XMLHttpRequest();
    xhr.open("POST", `${SUPABASE_URL}/storage/v1/object/${BUCKET}/${encoded}`);
    xhr.setRequestHeader("Authorization", `Bearer ${session.access_token}`);
    xhr.setRequestHeader("apikey", SUPABASE_KEY);
    xhr.setRequestHeader("x-upsert", "false");
    xhr.setRequestHeader("cache-control", "max-age=3600");
    xhr.setRequestHeader("Content-Type", file.type || "application/octet-stream");
    xhr.upload.onprogress = (e) => { if (e.lengthComputable && e.total > 0) onProgress(e.loaded / e.total); };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) { resolve(); return; }
      let msg = `Upload failed (${xhr.status})`;
      try {
        const body = JSON.parse(xhr.responseText);
        msg = body.message || body.error || msg;
      } catch { /* not JSON */ }
      if (xhr.status === 413 || /exceeded the maximum allowed size/i.test(msg)) msg = `Over the ${formatSize(MAX_FILE_SIZE)} limit`;
      reject(new Error(msg));
    };
    xhr.onerror = () => reject(new Error("Network error — check your connection"));
    xhr.onabort = () => reject(new Error("Cancelled"));
    xhr.send(file);
  });
}

let uploadHideTimer = null;
function addUploadRow(file) {
  clearTimeout(uploadHideTimer);
  const panel = $("upload-panel");
  panel.classList.remove("hidden");
  const row = el("div", "upload-row");
  row.dataset.state = "queued";
  const top = el("div", "upload-row-top");
  const name = el("span", "upload-name", file.name);
  name.title = file.name;
  const status = el("span", "upload-status", "Waiting…");
  top.append(name, status);
  const bar = el("div", "upload-bar");
  bar.append(el("div"));
  row.append(top, bar);
  $("upload-list").append(row);
  updateUploadTitle();
  return row;
}
function setRowProgress(row, p) {
  row.dataset.state = "uploading";
  row.querySelector(".upload-bar div").style.width = `${Math.round(p * 100)}%`;
  row.querySelector(".upload-status").textContent = `${Math.round(p * 100)}%`;
}
function setRowState(row, s, message) {
  row.dataset.state = s;
  const status = row.querySelector(".upload-status");
  status.textContent = s === "done" ? "Done" : message || "Failed";
  status.title = status.textContent;
  updateUploadTitle();
}
function updateUploadTitle() {
  const rows = [...$("upload-list").children];
  const done = rows.filter((r) => r.dataset.state === "done").length;
  const failed = rows.filter((r) => r.dataset.state === "error").length;
  const pending = rows.length - done - failed;
  $("upload-title").textContent = pending
    ? `Uploading ${plural(pending, "file")}…`
    : failed
      ? `${done} uploaded · ${failed} failed`
      : `${plural(done, "file")} uploaded`;
}
function finishUploadPanel() {
  updateUploadTitle();
  if (state.activeUploads > 0) return;
  const failed = [...$("upload-list").children].some((r) => r.dataset.state === "error");
  if (failed) return; // keep visible so the error can be read
  clearTimeout(uploadHideTimer);
  uploadHideTimer = setTimeout(() => {
    if (state.activeUploads > 0) return;
    $("upload-panel").classList.add("hidden");
    $("upload-list").replaceChildren();
  }, 2500);
}
function hideUploadPanel() {
  $("upload-panel").classList.add("hidden");
  if (state.activeUploads === 0) $("upload-list").replaceChildren();
}

async function uploadOne(file, folderId, row, userId) {
  if (!state.user || state.user.id !== userId) { setRowState(row, "error", "Signed out"); return false; }
  const useB2 = currentPlan().backend === "b2" && state.hasPins; // needs the database update (provider column)
  let path = `${userId}/${uid()}-${storageSafeName(file.name)}`;
  setRowProgress(row, 0);
  try {
    if (useB2) {
      const grant = await storageApi({ action: "upload", name: file.name, size: file.size, type: file.type || "application/octet-stream" });
      path = grant.path;
      await putToUrl(grant.url, file, (p) => setRowProgress(row, p));
    } else {
      await putObject(path, file, (p) => setRowProgress(row, p));
    }
  } catch (err) {
    setRowState(row, "error", err.message);
    return false;
  }
  const { data, error } = await state.db
    .from("user_files")
    .insert({
      user_id: userId,
      name: file.name.slice(0, MAX_FILE_NAME),
      storage_path: path,
      size: file.size,
      mime_type: file.type || "application/octet-stream",
      folder_id: folderId,
      ...(useB2 ? { provider: "b2" } : {}),
    })
    .select(FILE_COLUMNS)
    .single();
  if (error) {
    await removeObjects([{ storage_path: path, provider: useB2 ? "b2" : "supabase" }]);
    if (isSetupError(error)) showSetupBanner();
    setRowState(row, "error", /row-level security/i.test(error.message) ? "Folder no longer exists" : error.message);
    return false;
  }
  data.provider = useB2 ? "b2" : "supabase";
  data.thumb_path = null;
  if (state.user && state.user.id === userId) {
    state.files.push(data);
    state.fresh.add(data.id);
    queueThumbForUpload(data, file);
    renderLibrary();
  }
  setRowState(row, "done");
  return true;
}
async function uploadFiles(fileList) {
  if (!state.user) return;
  if (!state.libraryReady) { toast("Please wait for your library to finish loading.", true); return; }
  const picked = [...fileList];
  if (!picked.length) return;
  const folderId = state.folderId;
  const userId = state.user.id;
  let projected = usedBytes() + state.reservedBytes;
  const queue = [];
  const skipped = [];
  for (const file of picked) {
    if (file.size > MAX_FILE_SIZE) { skipped.push(`${file.name} is over the ${formatSize(MAX_FILE_SIZE)} limit.`); continue; }
    if (projected + file.size > storageLimit()) { skipped.push(`Not enough storage left for ${file.name}.`); continue; }
    projected += file.size;
    queue.push(file);
  }
  if (skipped.length) toast(skipped.length === 1 ? skipped[0] : `${plural(skipped.length, "file")} skipped — too large or not enough space.`, true);
  if (!queue.length) return;

  const rows = queue.map(addUploadRow);
  state.reservedBytes += queue.reduce((n, f) => n + f.size, 0);
  state.activeUploads++;
  const uploaded = [];
  try {
    for (let i = 0; i < queue.length; i++) {
      const ok = await uploadOne(queue[i], folderId, rows[i], userId);
      state.reservedBytes -= queue[i].size;
      if (ok) uploaded.push(queue[i].name);
    }
  } finally {
    state.activeUploads--;
    if (state.activeUploads === 0) state.reservedBytes = 0;
  }
  finishUploadPanel();
  if (uploaded.length && !skipped.length) toast(uploaded.length === 1 ? `${uploaded[0]} uploaded.` : `${uploaded.length} files uploaded.`);
}

/* ---------- Drag & drop ---------- */
let dragDepth = 0;
const dragHasFiles = (e) => Array.from(e.dataTransfer?.types || []).includes("Files");
const canDrop = () => Boolean(state.user && state.libraryReady && !document.querySelector("dialog[open]"));
function setupDragAndDrop() {
  const overlay = $("drop-overlay");
  window.addEventListener("dragenter", (e) => {
    if (!dragHasFiles(e)) return;
    e.preventDefault();
    if (!canDrop()) return;
    dragDepth++;
    overlay.classList.remove("hidden");
  });
  window.addEventListener("dragover", (e) => {
    if (!dragHasFiles(e)) return;
    e.preventDefault(); // stops the browser opening the file
    e.dataTransfer.dropEffect = canDrop() ? "copy" : "none";
  });
  window.addEventListener("dragleave", (e) => {
    if (!dragHasFiles(e)) return;
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) overlay.classList.add("hidden");
  });
  window.addEventListener("drop", (e) => {
    if (!dragHasFiles(e)) return;
    e.preventDefault();
    dragDepth = 0;
    overlay.classList.add("hidden");
    if (!canDrop()) return;
    const files = [];
    let skippedFolders = 0;
    const items = Array.from(e.dataTransfer.items || []);
    if (items.length) {
      for (const item of items) {
        if (item.kind !== "file") continue;
        const entry = typeof item.webkitGetAsEntry === "function" ? item.webkitGetAsEntry() : null;
        if (entry && entry.isDirectory) { skippedFolders++; continue; }
        const f = item.getAsFile();
        if (f) files.push(f);
      }
    } else {
      files.push(...Array.from(e.dataTransfer.files || []));
    }
    if (skippedFolders) toast("Folders can't be dropped directly — create a folder here, then drop its files in.", true);
    uploadFiles(files);
  });
}

/* ---------- Wiring ---------- */
function wireEvents() {
  document.querySelectorAll("[data-icon]").forEach((node) => node.insertAdjacentHTML("afterbegin", icon(node.dataset.icon)));
  document.querySelectorAll(".theme-toggle").forEach((b) => b.addEventListener("click", toggleTheme));

  // Auth
  $("login-tab").addEventListener("click", () => setAuthMode("login"));
  $("signup-tab").addEventListener("click", () => setAuthMode("signup"));
  $("auth-form").addEventListener("submit", handleAuthSubmit);
  $("forgot-btn").addEventListener("click", handleForgotPassword);
  $("password-form").addEventListener("submit", handlePasswordSubmit);
  $("sign-out").addEventListener("click", handleSignOut);
  $("brand-home").addEventListener("click", (e) => { e.preventDefault(); openFolder(null); });

  // Library
  $("upload-btn").addEventListener("click", () => $("file-input").click());
  $("empty-upload").addEventListener("click", () => $("file-input").click());
  $("new-folder-btn").addEventListener("click", createFolder);
  $("file-input").addEventListener("change", (e) => {
    const picked = Array.from(e.target.files || []);
    e.target.value = "";
    uploadFiles(picked);
  });
  $("search").addEventListener("input", renderLibrary);
  $("search").addEventListener("keydown", (e) => { if (e.key === "Escape") { e.target.value = ""; renderLibrary(); } });
  try {
    const savedSort = localStorage.getItem("cloud-sort");
    if (savedSort && [...$("sort").options].some((o) => o.value === savedSort)) $("sort").value = savedSort;
  } catch { /* ignore */ }
  $("sort").addEventListener("change", () => {
    try { localStorage.setItem("cloud-sort", $("sort").value); } catch { /* ignore */ }
    renderLibrary();
  });
  $("upload-close").addEventListener("click", hideUploadPanel);

  // Share dialog
  $("create-share").addEventListener("click", createShareLink);
  $("copy-share").addEventListener("click", copyShareLink);
  $("share-expiry").addEventListener("change", resetShareResult);
  $("native-share").addEventListener("click", () => {
    const file = state.shareFile;
    navigator.share({ title: file ? file.name : "Shared file", url: $("share-url").value }).catch(() => {});
  });

  // Generic dialog behaviour
  document.querySelectorAll("[data-close]").forEach((b) => b.addEventListener("click", () => closeDialog(b.closest("dialog"))));
  document.querySelectorAll("dialog").forEach((d) => {
    d.addEventListener("click", (e) => { if (e.target === d) closeDialog(d); });
    d.addEventListener("cancel", (e) => { e.preventDefault(); closeDialog(d); });
  });
  $("confirm-ok").addEventListener("click", () => closeDialog($("confirm-dialog"), "ok"));
  $("name-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const err = nameValidator($("name-input").value);
    if (err) { $("name-error").textContent = err; $("name-input").focus(); return; }
    closeDialog($("name-dialog"), "ok");
  });
  $("name-input").addEventListener("input", () => { $("name-error").textContent = ""; });
  $("move-form").addEventListener("submit", (e) => { e.preventDefault(); closeDialog($("move-dialog"), "ok"); });

  // Menu
  document.addEventListener("pointerdown", (e) => {
    if (!menuAnchor) return;
    if ($("menu").contains(e.target) || menuAnchor.contains(e.target)) return;
    closeMenu();
  });
  document.addEventListener("keydown", (e) => {
    if (!menuAnchor) return;
    const items = [...$("menu").querySelectorAll(".menu-item")];
    const i = items.indexOf(document.activeElement);
    if (e.key === "Escape") { const a = menuAnchor; closeMenu(); a.focus(); e.preventDefault(); }
    else if (e.key === "ArrowDown") { items[(i + 1) % items.length]?.focus(); e.preventDefault(); }
    else if (e.key === "ArrowUp") { items[(i - 1 + items.length) % items.length]?.focus(); e.preventDefault(); }
    else if (e.key === "Tab") closeMenu();
  });
  window.addEventListener("resize", closeMenu);
  window.addEventListener("scroll", closeMenu, { passive: true });

  // Don't lose uploads by accident
  window.addEventListener("beforeunload", (e) => {
    if (state.activeUploads > 0) { e.preventDefault(); e.returnValue = ""; }
  });

  setupDragAndDrop();
  wireViewer();
  Player.wire();
  // Phones are narrow: a shorter hint keeps the whole word visible.
  const narrow = matchMedia("(max-width: 760px)");
  const hint = () => { $("search").placeholder = narrow.matches ? "Search" : "Search everything"; };
  hint();
  if (narrow.addEventListener) narrow.addEventListener("change", hint);
}

/* ---------- Animated dialog close ---------- */
function closeDialog(d, value = "cancel") {
  if (!d || !d.open || d.classList.contains("is-closing")) return;
  d.classList.add("is-closing");
  let done = false;
  const fin = () => { if (done) return; done = true; d.classList.remove("is-closing"); d.close(value); };
  d.addEventListener("animationend", (e) => { if (e.target === d) fin(); });
  setTimeout(fin, 280);
}

/* ---------- Storage service (Backblaze B2 via Netlify Function) ---------- */
const isB2 = (f) => f && f.provider === "b2";
async function storageApi(body) {
  const { data: { session } } = await state.db.auth.getSession();
  if (!session) throw new Error("Your session expired. Please sign in again.");
  let res;
  try {
    res = await fetch(STORAGE_API, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${session.access_token}` }, body: JSON.stringify(body) });
  } catch { throw new Error("Network error — check your connection"); }
  let data = null;
  try { data = await res.json(); } catch { /* not JSON */ }
  if (!res.ok) throw new Error((data && data.error) || (res.status === 404 ? "The storage service isn't deployed yet" : `Storage error (${res.status})`));
  return data;
}
/* Link signing is batched: many cards asking at once become one request per storage service. */
let signQueue = null;
function signQueued(provider, path, seconds) {
  return new Promise((resolve, reject) => {
    if (!signQueue) { signQueue = []; setTimeout(flushSignQueue, 40); }
    signQueue.push({ provider: provider === "b2" ? "b2" : "supabase", path, seconds, resolve, reject });
  });
}
async function flushSignQueue() {
  const items = signQueue || [];
  signQueue = null;
  const groups = new Map();
  for (const it of items) {
    const key = `${it.provider}|${it.seconds}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(it);
  }
  for (const list of groups.values()) {
    const { provider, seconds } = list[0];
    for (let i = 0; i < list.length; i += 100) {
      const chunk = list.slice(i, i + 100);
      try {
        if (provider === "b2") {
          const { urls } = await storageApi({ action: "sign", paths: chunk.map((c) => c.path), seconds });
          chunk.forEach((c, k) => c.resolve(urls[k]));
        } else {
          const { data, error } = await state.db.storage.from(BUCKET).createSignedUrls(chunk.map((c) => c.path), seconds);
          if (error) throw error;
          const byPath = new Map((data || []).map((r) => [r.path, r]));
          chunk.forEach((c) => {
            const r = byPath.get(c.path);
            if (r && r.signedUrl) c.resolve(r.signedUrl); else c.reject(new Error((r && r.error) || "File not found"));
          });
        }
      } catch (e) { chunk.forEach((c) => c.reject(e)); }
    }
  }
}
async function downloadUrl(file, seconds) {
  if (isB2(file)) {
    const { urls } = await storageApi({ action: "sign", paths: [file.storage_path], seconds, download: file.name });
    return urls[0];
  }
  const { data, error } = await state.db.storage.from(BUCKET).createSignedUrl(file.storage_path, seconds, { download: file.name });
  if (error) throw error;
  return data.signedUrl;
}
/* Deletes files from storage, together with their small preview images. */
async function removeObjects(files) {
  try {
    const sb = [], onB2 = [];
    for (const f of files) {
      const list = isB2(f) ? onB2 : sb;
      list.push(f.storage_path);
      if (f.thumb_path && f.thumb_path !== "none") list.push(f.thumb_path);
    }
    for (let i = 0; i < sb.length; i += 100) {
      const { error } = await state.db.storage.from(BUCKET).remove(sb.slice(i, i + 100));
      if (error) return error.message;
    }
    for (let i = 0; i < onB2.length; i += 100) await storageApi({ action: "delete", paths: onB2.slice(i, i + 100) });
    return null;
  } catch (e) { return e.message || String(e); }
}
function putToUrl(url, file, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", url);
    xhr.setRequestHeader("Content-Type", file.type || "application/octet-stream");
    xhr.upload.onprogress = (e) => { if (e.lengthComputable && e.total > 0) onProgress(e.loaded / e.total); };
    xhr.onload = () => (xhr.status >= 200 && xhr.status < 300 ? resolve() : reject(new Error(`Upload failed (${xhr.status})`)));
    xhr.onerror = () => reject(new Error("Upload blocked — check your connection or the Backblaze CORS rules"));
    xhr.onabort = () => reject(new Error("Cancelled"));
    xhr.send(file);
  });
}

/* ---------- Pinning ---------- */
async function togglePin(kind, item) {
  if (!state.hasPins) { showSetupBanner(); toast("Run the database update (supabase-setup.sql) to turn on pinning.", true); return; }
  const next = !item.is_pinned;
  const { error } = await state.db.from(kind === "folder" ? "folders" : "user_files").update({ is_pinned: next }).eq("id", item.id);
  if (error) { toast(`Couldn't ${next ? "pin" : "unpin"}: ${error.message}`, true); return; }
  item.is_pinned = next;
  state.fresh.add(item.id);
  renderLibrary();
  toast(next ? "Pinned to top." : "Unpinned.");
}

/* ---------- Previews & thumbnails ----------
   Cards never download full-size originals. Each big image, PDF and song gets one small preview
   image, made in the browser the first time it's needed (or at upload) and stored next to the file.
   The full file is only fetched when you open it. */
const THUMB_KINDS = new Set(["image", "video", "pdf", "audio"]);
const THUMB_DIRECT_MAX = 200 * 1024;          // images this small are shown as they are
const THUMB_FALLBACK_MAX = 6 * 1024 * 1024;   // if a preview can't be made, show the original up to this size
const THUMB_PDF_MAX = 25 * 1024 * 1024;       // bigger PDFs keep their logo instead of a first-page preview
const THUMB_CACHE_MAX = 500;
const urlCache = new Map();        // storage path → { url, exp }
const thumbEls = new Map();        // file id → loaded <img>/<video> (kept so re-drawing the list never reloads it)
const thumbDur = new Map();        // file id → "1:23"
const thumbPending = new Map();    // file id → Promise of element
const thumbJobs = new Map();       // file id → Promise of { url } (preview being made)
const thumbFailed = new Set();
const thumbBlobUrls = new Set();
const isSafari = /^((?!chrome|android|crios|fxios|edg).)*safari/i.test(navigator.userAgent);
const canDecodeHere = (ext) => isSafari || !["heic", "heif", "tif", "tiff"].includes(ext);

async function signedPath(path, provider, seconds = 3600) {
  const hit = urlCache.get(path);
  if (hit && hit.exp > Date.now() + 120000) return hit.url;
  const url = await signQueued(provider, path, seconds);
  urlCache.set(path, { url, exp: Date.now() + seconds * 1000 });
  return url;
}
const signedUrl = (file, seconds = 3600) => signedPath(file.storage_path, file.provider, seconds);

function resetThumbCaches() {
  thumbEls.clear(); thumbDur.clear(); thumbPending.clear(); thumbJobs.clear(); thumbFailed.clear();
  jobQueue.length = 0;
  for (const u of thumbBlobUrls) { try { URL.revokeObjectURL(u); } catch { /* ignore */ } }
  thumbBlobUrls.clear();
}

/* A small work queue so a page full of big photos doesn't freeze the browser. */
const jobQueue = [];
let jobsRunning = 0;
function enqueueJob(fn) {
  return new Promise((resolve) => { jobQueue.push({ fn, resolve }); pumpJobs(); });
}
function pumpJobs() {
  while (jobsRunning < 2 && jobQueue.length) {
    const job = jobQueue.shift();
    jobsRunning++;
    job.fn().then(job.resolve, () => job.resolve(null)).finally(() => { jobsRunning--; pumpJobs(); });
  }
}
async function fetchOk(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`download failed (${res.status})`);
  return res;
}
/** Make the preview for one file. src says how to read the original (from the network or from a File just uploaded). */
async function makePacked(kind, ext, size, src) {
  if (kind === "image") return { packed: await Media.makeThumbFromBlob(await src.blob(), { svg: ext === "svg" }) };
  if (kind === "pdf") return size > THUMB_PDF_MAX ? {} : { packed: await Media.pdfThumb(await src.bytes()) };
  if (kind === "audio") {
    const tags = await Media.readAudioTags(await src.audio());
    if (!tags.cover) return { noCover: true };
    return { packed: await Media.makeThumbFromBlob(new Blob([tags.cover.bytes], { type: tags.cover.mime })) };
  }
  return {};
}
async function finishThumb(file, res) {
  if (res.noCover) { markNoThumb(file); return null; }
  if (!res.packed) return null;
  const url = URL.createObjectURL(res.packed.blob);
  thumbBlobUrls.add(url);
  persistThumb(file, res.packed);
  return { url };
}
async function generateThumb(file) {
  if (!state.user || thumbFailed.has(file.id)) return null;
  const { kind, ext } = fileKind(file.name);
  const size = Number(file.size) || 0;
  let url;
  try { url = await signedUrl(file, 3600); } catch { return null; }
  try {
    const res = await makePacked(kind, ext, size, {
      blob: async () => (await fetchOk(url)).blob(),
      bytes: async () => new Uint8Array(await (await fetchOk(url)).arrayBuffer()),
      audio: async () => Media.urlSource(url, size),
    });
    return await finishThumb(file, res);
  } catch {
    thumbFailed.add(file.id);
    return kind === "image" && size <= THUMB_FALLBACK_MAX ? { url } : null; // better the original than nothing
  }
}
function ensureThumb(file) {
  let job = thumbJobs.get(file.id);
  if (!job) { job = enqueueJob(() => generateThumb(file)); thumbJobs.set(file.id, job); }
  return job;
}
/** Right after an upload we already have the file, so its preview is made from it without downloading anything. */
function queueThumbForUpload(record, file) {
  const { kind, ext } = fileKind(record.name);
  if (kind !== "image" && kind !== "pdf" && kind !== "audio") return;
  if (kind === "image" && (Number(record.size) <= THUMB_DIRECT_MAX || !canDecodeHere(ext))) return;
  thumbJobs.set(record.id, enqueueJob(async () => {
    try {
      const res = await makePacked(kind, ext, file.size, {
        blob: async () => file,
        bytes: async () => new Uint8Array(await file.arrayBuffer()),
        audio: async () => Media.blobSource(file),
      });
      return await finishThumb(record, res);
    } catch { thumbFailed.add(record.id); return null; }
  }));
}
async function markNoThumb(file) {
  if (!state.hasThumbs || !state.user) return;
  const { error } = await state.db.from("user_files").update({ thumb_path: "none" }).eq("id", file.id).is("thumb_path", null);
  if (error) return;
  file.thumb_path = "none";
  const local = state.files.find((f) => f.id === file.id);
  if (local) local.thumb_path = "none";
}
/** Store a finished preview next to its file so no browser ever has to make it again. */
async function persistThumb(file, packed) {
  if (!state.hasThumbs || !state.user) return;
  const userId = state.user.id;
  let path;
  try {
    if (isB2(file)) {
      const grant = await storageApi({ action: "thumb-upload", ext: packed.ext, size: packed.blob.size });
      path = grant.path;
      await putToUrl(grant.url, packed.blob, () => {});
    } else {
      path = `${userId}/thumbs/${uid()}.${packed.ext}`;
      await putObject(path, packed.blob, () => {});
    }
  } catch { return; } // not fatal: the preview just gets made again next time
  if (!state.user || state.user.id !== userId) return;
  const { data, error } = await state.db.from("user_files").update({ thumb_path: path }).eq("id", file.id).is("thumb_path", null).select("id");
  if (error || !data || !data.length) {
    // The file was deleted meanwhile, or another tab got there first: don't leave an orphan behind.
    await removeObjects([{ storage_path: path, provider: file.provider }]);
    if (error && isSetupError(error)) state.hasThumbs = false;
    return;
  }
  file.thumb_path = path;
  const local = state.files.find((f) => f.id === file.id);
  if (local) local.thumb_path = path;
}

function loadImageElement(url, small) {
  return new Promise((resolve) => {
    const m = new Image();
    m.className = "thumb-media";
    m.alt = "";
    m.decoding = "async";
    m.draggable = false;
    if (small) m.dataset.small = "1";
    m.addEventListener("load", () => resolve(m), { once: true });
    m.addEventListener("error", () => resolve(null), { once: true });
    m.src = url;
  });
}
function fmtDuration(s) {
  if (!Number.isFinite(s) || s <= 0) return "";
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = Math.floor(s % 60);
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}` : `${m}:${String(sec).padStart(2, "0")}`;
}
function buildVideoThumb(file) {
  return new Promise(async (resolve) => {
    let url;
    try { url = await signedUrl(file); } catch { resolve(null); return; }
    const m = document.createElement("video");
    m.className = "thumb-media";
    m.muted = true; m.playsInline = true; m.preload = "metadata";
    const timer = setTimeout(() => resolve(null), 25000);
    m.addEventListener("loadedmetadata", () => { const t = fmtDuration(m.duration); if (t) thumbDur.set(file.id, t); });
    m.addEventListener("loadeddata", () => { clearTimeout(timer); resolve(m); }, { once: true });
    m.addEventListener("error", () => { clearTimeout(timer); resolve(null); }, { once: true });
    m.src = `${url}#t=0.1`;
  });
}
async function buildThumbElement(file, kind, ext) {
  if (kind === "video") return buildVideoThumb(file);
  if (file.thumb_path === "none") return null;
  let url = null, small = false;
  if (file.thumb_path) url = await signedPath(file.thumb_path, file.provider, 3600);
  else if (kind === "image" && Number(file.size) <= THUMB_DIRECT_MAX) { url = await signedUrl(file, 3600); small = true; }
  else if (kind === "image" && !canDecodeHere(ext)) return null;
  else { const made = await ensureThumb(file); url = made && made.url; small = Boolean(made && made.url && !thumbBlobUrls.has(made.url)); }
  return url ? loadImageElement(url, small) : null;
}
function thumbElement(file, kind, ext) {
  const hit = thumbEls.get(file.id);
  if (hit) return Promise.resolve(hit);
  let p = thumbPending.get(file.id);
  if (!p) {
    p = buildThumbElement(file, kind, ext).catch(() => null).then((elm) => {
      thumbPending.delete(file.id);
      if (elm) {
        thumbEls.set(file.id, elm);
        if (thumbEls.size > THUMB_CACHE_MAX) thumbEls.delete(thumbEls.keys().next().value);
      }
      return elm;
    });
    thumbPending.set(file.id, p);
  }
  return p;
}
function attachThumb(box, elm) {
  if (!box.isConnected) return;
  box.prepend(elm);
  const d = box.querySelector(".duration"), t = thumbDur.get(box.__file.id);
  if (d && t) { d.textContent = t; d.classList.remove("hidden"); }
  box.classList.add("has-media");
  requestAnimationFrame(() => elm.classList.add("is-loaded"));
}
async function loadThumb(box) {
  const file = box.__file;
  if (!file || !box.isConnected) return;
  const { kind, ext } = fileKind(file.name);
  const elm = await thumbElement(file, kind, ext);
  if (elm) attachThumb(box, elm);
}
const thumbIO = "IntersectionObserver" in window
  ? new IntersectionObserver((entries) => {
      for (const e of entries) if (e.isIntersecting) { thumbIO.unobserve(e.target); loadThumb(e.target); }
    }, { rootMargin: "300px" })
  : null;
function observeThumb(t) { if (thumbIO) thumbIO.observe(t); else setTimeout(() => loadThumb(t), 0); }

/* ---------- Viewer (images, videos, PDFs, and a friendly card for everything else) ---------- */
const viewer = { i: -1, list: [], token: 0, opener: null, open: false, base: null, pdf: null, fit: null };
function viewKind(file) {
  const k = fileKind(file.name).kind;
  return k === "image" || k === "video" || k === "pdf" ? k : "none";
}
function openViewer(file) {
  const i = state.viewList.findIndex((f) => f.id === file.id);
  if (i < 0) return;
  closeMenu();
  viewer.list = state.viewList.slice();
  viewer.opener = document.activeElement;
  viewer.open = true;
  const v = $("viewer");
  v.classList.remove("hidden", "closing");
  document.documentElement.classList.add("no-scroll");
  v.focus({ preventScroll: true });
  showViewerItem(i, 0);
}
function closeViewer(immediate = false) {
  if (!viewer.open) return;
  viewer.open = false;
  viewer.token++;
  if (viewer.pdf) { viewer.pdf.destroy(); viewer.pdf = null; }
  viewer.fit = null;
  const v = $("viewer"), stage = $("viewer-stage");
  stage.querySelectorAll("video").forEach((m) => m.pause());
  const finish = () => {
    if (viewer.open) return;
    v.classList.add("hidden");
    v.classList.remove("closing");
    stage.replaceChildren();
    document.documentElement.classList.remove("no-scroll");
    const o = viewer.opener;
    viewer.opener = null;
    if (o && o.isConnected && typeof o.focus === "function") o.focus({ preventScroll: true });
  };
  if (immediate) { finish(); return; }
  v.classList.add("closing");
  setTimeout(finish, 230);
}
function viewerError(message, file) {
  const box = el("div", "viewer-msg");
  box.append(el("p", null, message));
  const b = el("button", "primary-btn", "Download");
  b.type = "button";
  b.addEventListener("click", () => downloadFile(file));
  box.append(b);
  $("viewer-stage").replaceChildren(box);
}
function noPreviewCard(file) {
  const { kind, ext } = fileKind(file.name);
  const box = el("div", "viewer-file");
  const logo = el("div", "viewer-logo");
  logo.innerHTML = fileLogo(kind, ext);
  const name = el("strong", null, file.name);
  const note = el("p", null, `${formatSize(file.size)} · No preview for this file type`);
  const row = el("div", "viewer-file-actions");
  const dl = el("button", "primary-btn", "Download");
  dl.type = "button";
  dl.addEventListener("click", () => downloadFile(file));
  const sh = el("button", "viewer-ghost", "Share link");
  sh.type = "button";
  sh.addEventListener("click", () => openShare(file));
  row.append(dl, sh);
  box.append(logo, name, note, row);
  return box;
}
/* Size an image to the space available from its shape, so the small preview and the full image occupy the same box. */
function fitImage(m, aspect) {
  const st = $("viewer-stage"), cs = getComputedStyle(st);
  const w = st.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
  const h = st.clientHeight - parseFloat(cs.paddingTop) - parseFloat(cs.paddingBottom);
  if (!(w > 0 && h > 0 && aspect > 0)) return;
  const bw = Math.min(w, h * aspect);
  m.style.width = `${Math.floor(bw)}px`;
  m.style.height = `${Math.floor(bw / aspect)}px`;
  m.style.maxWidth = "none";
  m.style.maxHeight = "none";
}
function showImageItem(file, url, token, dir) {
  const stage = $("viewer-stage");
  const media = new Image();
  media.className = "viewer-media image";
  media.alt = file.name;
  media.decoding = "async";
  media.style.setProperty("--dx", `${dir * 48}px`);
  const ph = thumbEls.get(file.id);
  const usePreview = ph && ph.tagName === "IMG" && ph.dataset.small !== "1" && ph.naturalWidth > 0 && ph.naturalHeight > 0;
  if (usePreview) {
    // Show the small preview instantly, then swap in the full-resolution image once it has loaded.
    const aspect = ph.naturalWidth / ph.naturalHeight;
    media.classList.add("is-preview");
    fitImage(media, aspect);
    viewer.fit = { media, aspect };
    media.src = ph.currentSrc || ph.src;
    stage.append(media);
    const show = () => {
      if (token !== viewer.token) return;
      stage.querySelector(".spinner")?.remove();
      requestAnimationFrame(() => media.classList.add("ready"));
    };
    if (typeof media.decode === "function") media.decode().then(show, show); else show();
    const full = new Image();
    full.decoding = "async";
    full.onload = async () => {
      try { await full.decode(); } catch { /* shown anyway */ }
      if (token !== viewer.token) return;
      media.src = url;
      media.classList.remove("is-preview");
    };
    full.onerror = () => { if (token === viewer.token) toast("Couldn't load the full-size image.", true); };
    full.src = url;
    return;
  }
  const ready = () => {
    if (token !== viewer.token) return;
    stage.querySelector(".spinner")?.remove();
    requestAnimationFrame(() => media.classList.add("ready"));
  };
  media.addEventListener("load", ready, { once: true });
  media.addEventListener("error", () => { if (token === viewer.token) viewerError("This file can't be previewed in your browser.", file); }, { once: true });
  media.src = url;
  stage.append(media);
}
function pdfProblem(err) {
  const name = err && err.name;
  if (name === "PasswordException") return "This PDF is password-protected. Download it to open it.";
  if (name === "InvalidPDFException") return "This PDF looks damaged and can't be previewed.";
  return "This PDF can't be previewed in your browser.";
}
async function showPdfItem(file, url, token) {
  const stage = $("viewer-stage");
  const box = el("div", "viewer-pdf");
  box.tabIndex = 0;
  box.setAttribute("aria-label", `${file.name}, PDF document`);
  stage.append(box);
  try {
    const handle = await Media.showPdf(box, url, {
      isCurrent: () => token === viewer.token,
      onPages: (n) => { if (token === viewer.token) $("viewer-meta").textContent = `${formatSize(file.size)} · ${plural(n, "page")} · ${viewer.i + 1} of ${viewer.list.length}`; },
      onFirstPage: (err) => {
        if (token !== viewer.token) return;
        if (err) { viewerError(pdfProblem(err), file); return; }
        stage.querySelector(".spinner")?.remove();
        box.classList.add("ready");
        box.focus({ preventScroll: true });
      },
    });
    if (token !== viewer.token) { handle.destroy(); return; }
    viewer.pdf = handle;
  } catch (err) {
    if (token === viewer.token) viewerError(pdfProblem(err), file);
  }
}
async function showViewerItem(i, dir) {
  const file = viewer.list[i];
  if (!file) return;
  viewer.i = i;
  viewer.base = null;
  viewer.fit = null;
  const token = ++viewer.token;
  const kind = viewKind(file);
  const stage = $("viewer-stage");
  if (viewer.pdf) { viewer.pdf.destroy(); viewer.pdf = null; }
  stage.querySelectorAll("video").forEach((m) => m.pause());
  $("viewer-name").textContent = file.name;
  $("viewer-meta").textContent = `${formatSize(file.size)} · ${i + 1} of ${viewer.list.length}`;
  $("viewer-prev").disabled = i === 0;
  $("viewer-next").disabled = i === viewer.list.length - 1;
  if (kind === "none") { stage.replaceChildren(noPreviewCard(file)); return; }
  stage.replaceChildren(el("span", "spinner"));
  let url;
  try { url = await signedUrl(file, 7200); }
  catch (err) { if (token === viewer.token) viewerError(`Couldn't load this file: ${err.message || err}`, file); return; }
  if (token !== viewer.token) return;
  if (kind === "pdf") { showPdfItem(file, url, token); return; }
  if (kind === "image") { showImageItem(file, url, token, dir); return; }
  const media = document.createElement("video");
  media.className = "viewer-media video";
  media.style.setProperty("--dx", `${dir * 48}px`);
  media.controls = true; media.preload = "auto"; media.playsInline = true;
  media.addEventListener("loadeddata", () => {
    if (token !== viewer.token) return;
    stage.querySelector(".spinner")?.remove();
    requestAnimationFrame(() => media.classList.add("ready"));
    const p = media.play();
    if (p && p.catch) p.catch(() => {});
  }, { once: true });
  media.addEventListener("error", () => { if (token === viewer.token) viewerError("This file can't be previewed in your browser.", file); }, { once: true });
  media.src = url;
  stage.append(media);
}
function stepViewer(d) {
  const j = viewer.i + d;
  if (j >= 0 && j < viewer.list.length) showViewerItem(j, d);
}
function wireViewer() {
  const v = $("viewer"), stage = $("viewer-stage");
  $("viewer-close").addEventListener("click", () => closeViewer());
  $("viewer-prev").addEventListener("click", () => stepViewer(-1));
  $("viewer-next").addEventListener("click", () => stepViewer(1));
  $("viewer-download").addEventListener("click", () => { const f = viewer.list[viewer.i]; if (f) downloadFile(f); });
  $("viewer-share").addEventListener("click", () => { const f = viewer.list[viewer.i]; if (f) openShare(f); });
  window.addEventListener("resize", () => { if (viewer.open && viewer.fit) fitImage(viewer.fit.media, viewer.fit.aspect); });
  stage.addEventListener("click", (e) => {
    if (e.target === stage) { closeViewer(); return; }
    const m = e.target;
    if (m.classList && m.classList.contains("image") && matchMedia("(hover: hover)").matches) {
      if (!m.classList.contains("zoomed")) {
        const r = m.getBoundingClientRect();
        viewer.base = r;
        m.style.transformOrigin = `${((e.clientX - r.left) / r.width) * 100}% ${((e.clientY - r.top) / r.height) * 100}%`;
      }
      m.classList.toggle("zoomed");
    }
  });
  stage.addEventListener("pointermove", (e) => {
    const m = stage.querySelector(".viewer-media.zoomed"), b = viewer.base;
    if (!m || !b) return;
    const x = Math.min(100, Math.max(0, ((e.clientX - b.left) / b.width) * 100));
    const y = Math.min(100, Math.max(0, ((e.clientY - b.top) / b.height) * 100));
    m.style.transformOrigin = `${x}% ${y}%`;
  });
  let sx = 0, sy = 0;
  stage.addEventListener("touchstart", (e) => { sx = e.touches[0].clientX; sy = e.touches[0].clientY; }, { passive: true });
  stage.addEventListener("touchend", (e) => {
    if (/^(VIDEO|AUDIO)$/.test(e.target.tagName) || (e.target.closest && e.target.closest(".viewer-pdf"))) return;
    if (window.visualViewport && window.visualViewport.scale > 1.05) return;
    const t = e.changedTouches[0], dx = t.clientX - sx, dy = t.clientY - sy;
    if (Math.abs(dx) > 70 && Math.abs(dy) < 60) stepViewer(dx < 0 ? 1 : -1);
  }, { passive: true });
  document.addEventListener("keydown", (e) => {
    if (!viewer.open || document.querySelector("dialog[open]")) return;
    const inMedia = /^(VIDEO|AUDIO)$/.test(e.target.tagName);
    if (e.key === "Escape") { closeViewer(); e.preventDefault(); }
    else if (e.key === "ArrowRight" && !inMedia) { stepViewer(1); e.preventDefault(); }
    else if (e.key === "ArrowLeft" && !inMedia) { stepViewer(-1); e.preventDefault(); }
    else if (e.key === "Tab") {
      const f = [...v.querySelectorAll("button:not(:disabled), video, .viewer-pdf")];
      if (!f.length) { e.preventDefault(); return; }
      const first = f[0], last = f[f.length - 1];
      if (e.shiftKey && (document.activeElement === first || document.activeElement === v)) { last.focus(); e.preventDefault(); }
      else if (!e.shiftKey && document.activeElement === last) { first.focus(); e.preventDefault(); }
    }
  });
}

/* ---------- Motion ---------- */
const revealIO = "IntersectionObserver" in window
  ? new IntersectionObserver((entries) => {
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        revealIO.unobserve(e.target);
        e.target.classList.add("in");
        setTimeout(() => e.target.classList.remove("reveal", "in"), 1500);
      }
    }, { rootMargin: "0px 0px -6% 0px", threshold: 0.05 })
  : null;
function reveal(node) {
  if (!revealIO) return;
  node.classList.add("reveal");
  revealIO.observe(node);
}
function setupMotion() {
  const reduce = matchMedia("(prefers-reduced-motion: reduce)");
  let ticking = false;
  const onScroll = () => {
    if (ticking) return;
    ticking = true;
    requestAnimationFrame(() => {
      ticking = false;
      const y = window.scrollY;
      document.querySelectorAll(".topbar").forEach((t) => t.classList.toggle("scrolled", y > 8));
      const w = document.querySelector("#app-screen .welcome");
      if (w && !reduce.matches) w.style.setProperty("--p", Math.min(1, y / 420).toFixed(3));
    });
  };
  window.addEventListener("scroll", onScroll, { passive: true });
  onScroll();

  const orb = $("ambient");
  if (orb && matchMedia("(hover: hover)").matches && !reduce.matches) {
    let tx = window.innerWidth / 2, ty = window.innerHeight / 3, cx = tx, cy = ty, raf = 0;
    const tick = () => {
      cx += (tx - cx) * 0.08; cy += (ty - cy) * 0.08;
      orb.style.transform = `translate3d(${cx}px, ${cy}px, 0) translate(-50%, -50%)`;
      raf = Math.abs(tx - cx) + Math.abs(ty - cy) > 0.5 ? requestAnimationFrame(tick) : 0;
    };
    window.addEventListener("pointermove", (e) => { tx = e.clientX; ty = e.clientY; if (!raf) raf = requestAnimationFrame(tick); }, { passive: true });
    tick();
    orb.classList.add("on");
  }
  $("library").addEventListener("pointermove", (e) => {
    if (e.pointerType !== "mouse") return;
    const c = e.target.closest(".card");
    if (!c) return;
    const r = c.getBoundingClientRect();
    c.style.setProperty("--mx", `${e.clientX - r.left}px`);
    c.style.setProperty("--my", `${e.clientY - r.top}px`);
  });
  document.querySelectorAll("[data-reveal]").forEach(reveal);
}

/* ---------- Start ---------- */
function init() {
  applyTheme(currentTheme());
  wireEvents();
  setupMotion();
  setAuthMode("login");

  const configured = SUPABASE_URL.startsWith("https://") && SUPABASE_KEY && !/YOUR[_-]/i.test(SUPABASE_URL + SUPABASE_KEY);
  if (!configured || !window.supabase || typeof window.supabase.createClient !== "function") {
    showAuth();
    $("auth-hint").textContent = !configured
      ? "Setup needed: add your Supabase URL and anon key in config.js."
      : "Couldn't reach Supabase. Check your connection and refresh the page.";
    $("auth-submit").disabled = true;
    $("forgot-btn").disabled = true;
    return;
  }

  state.db = window.supabase.createClient(SUPABASE_URL, SUPABASE_KEY, {
    auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true },
  });

  // Supabase recommends never awaiting other Supabase calls inside this callback,
  // so the real work is deferred with setTimeout.
  state.db.auth.onAuthStateChange((event, session) => {
    setTimeout(() => {
      if (session?.user) showApp(session.user);
      else showAuth();
      if (event === "PASSWORD_RECOVERY") openPasswordDialog();
    }, 0);
  });

  // Safety net: never leave the spinner up forever.
  setTimeout(() => { if (!$("boot").classList.contains("hidden")) showAuth(); }, 8000);
}

init();
