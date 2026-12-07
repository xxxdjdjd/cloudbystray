// Your Supabase project URL and anon/publishable key.
// These are public, browser-safe values. NEVER put a service_role / secret key here.
window.CLOUD_CONFIG = {
  supabaseUrl: "https://qpnqtzlilomiykqcblus.supabase.co",
  supabaseAnonKey: "sb_publishable_KpeCE54K5r7R0nzB0U3MOQ_OsCa_1TJ",

  // ---- Owner accounts (you) -------------------------------------------------
  // These emails get their own storage limit and storage backend.
  // Keep this list equal to OWNER_EMAILS in Netlify (comma-separated there).
  ownerEmails: ["atv102102@gmail.com"],
  ownerStorageBackend: "b2",   // "b2" (Backblaze, needs the Netlify setup) or "supabase"
  ownerStorageLimitGB: 10,     // keep equal to OWNER_QUOTA_GB in Netlify

  // ---- Everyone else --------------------------------------------------------
  // Where other accounts' uploads go, and how much each account may use.
  // Supabase's free 1 GB is shared by ALL these accounts together, so one account
  // at 1 GB can fill it. Lower this before opening sign-ups widely.
  storageBackend: "supabase",
  storageLimitGB: 1,

  // Largest single file. Keep it equal to MAX_FILE_MB in Netlify (and the Supabase bucket limit, 50 MB).
  maxFileSizeMB: 50
};
