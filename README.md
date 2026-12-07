# Cloud — Netlify + Supabase + Backblaze B2

A minimal, Apple-inspired file storage website. The site is hosted on Netlify; Supabase handles accounts and the database; new files are stored in a private Backblaze B2 bucket (10 GB free) through a small Netlify Function (`netlify/functions/storage.js`). Files uploaded before the switch stay in Supabase and keep working.

## Features

- Email/password accounts, with "Forgot password?" reset
- Private uploads (up to 50 MB per file) with drag & drop anywhere on the page and live progress bars
- **Folders** — create, open, rename, delete (with everything inside), nested folders, breadcrumbs
- Move and rename files
- **Previews** — every card shows a small preview: photos (JPG, PNG, GIF, WebP, SVG, BMP, AVIF… and HEIC in Safari), the first page of PDFs, the cover art of songs, the first frame of videos. Files without a preview (TXT, ZIP, RAR, HTML, Word, Excel…) get their own file-type logo. Click to open the full-screen viewer (images, videos, PDFs with every page, a friendly card for everything else) with next/previous, zoom, download and share
- **Music player** — tap any MP3, FLAC, M4A, WAV, OGG or AAC file: cover art (read from the file's tags), a softly moving blurred background in the cover's colours, play/pause, previous/next, seek bar, volume, an "Up next" list, full screen, crossfade between songs, and lock-screen controls on phones. Keyboard: Space play/pause, ← → seek 5 s, Shift+← → previous/next, ↑ ↓ volume, M mute, F full screen, Esc close
- **Pinning** — pin files and folders to the top of their list
- Apple-style motion throughout (respects “Reduce motion”)
- **Storage meter** — how much of your plan you've used and how much is left; uploads that won't fit are blocked
- Search across every folder, sort by date, name or size
- Expiring share links (1 hour, 1 day or 7 days)
- Light and dark mode (follows your device until you pick one)
- Works on phones

## Updating an existing site (you already have Supabase + Netlify set up)

1. **Update the database** — Supabase Dashboard → **SQL Editor** → New query → paste all of `supabase-setup.sql` → **Run**. It's safe to run again: your accounts and files are kept. It adds folders, pinning, the preview-image column and the permissions they need. Until you run it, the site still works but pinning is switched off, previews are rebuilt every visit (slower) and a banner tells you to run it.
2. **Check `config.js`** — it already contains your Project URL and publishable key. Accounts listed in `ownerEmails` use `ownerStorageBackend` and `ownerStorageLimitGB` (Backblaze B2, 10 GB); every other account uses `storageBackend` and `storageLimitGB` (Supabase, 1 GB each).
3. **Deploy** — Netlify → your site → **Deploys** → drag the whole project folder (the one that contains `index.html`) onto the drop area.
4. Hard-refresh the site (Ctrl/Cmd + Shift + R).

## Backblaze B2 storage setup

1. Create a Backblaze account and open **B2 Cloud Storage → Buckets → Create a Bucket**. Pick a unique name (for example `cloud-files-yourname`) and keep it **Private**.
2. Open the bucket and copy its **Endpoint**, which looks like `s3.us-west-004.backblazeb2.com`. Use it exactly as shown; a wrong region number causes signature errors.
3. **Application Keys → Add a New Application Key**: restrict it to your bucket with **Read and Write** access. Copy the **keyID** and **applicationKey** (shown once). Don't use the master key.
4. CORS (lets the browser send files straight to your bucket). Bucket → **Bucket Settings → CORS Rules** → choose **Share everything in this bucket with exactly one origin**, enter your site address exactly (`https://YOUR-SITE.netlify.app`, no trailing slash), set the API to **S3 Compatible API** (or **Both**) and click **Save**. If uploads then fail with "Upload blocked", Backblaze's preset isn't enough: apply a custom rule with Backblaze's command-line tool instead (its web page only offers presets). The rule is:
   `[{"corsRuleName":"cloud-site","allowedOrigins":["https://YOUR-SITE.netlify.app"],"allowedOperations":["s3_put","s3_get","s3_head"],"allowedHeaders":["content-type"],"exposeHeaders":["ETag"],"maxAgeSeconds":3600}]`
   Run it as `b2 bucket update --cors-rules '<the rule above>' YOUR-BUCKET allPrivate` (older versions: `b2 update-bucket ...`) after signing in with `b2 account authorize` (older: `b2 authorize-account`) using your master key, which can change bucket settings.
5. Netlify → your site → **Site configuration → Environment variables**, add `B2_ENDPOINT`, `B2_BUCKET`, `B2_KEY_ID` and `B2_APPLICATION_KEY` (mark it secret). Optional: `OWNER_EMAILS` (comma-separated, default `atv102102@gmail.com`; only these accounts may upload to Backblaze), `OWNER_QUOTA_GB` (default 10) and `MAX_FILE_MB` (default 50), kept equal to `ownerEmails`, `ownerStorageLimitGB` and `maxFileSizeMB` in `config.js`; and `SIGN_CONTENT_LENGTH=0` if uploads fail with a signature error.
6. Run `supabase-setup.sql`, then deploy the whole folder (it includes `netlify/functions`). Environment variables only apply to deploys made after you add them.
7. Check the function: open `https://YOUR-SITE.netlify.app/.netlify/functions/storage` — you should see `{"error":"Use POST."}`. A 404 means functions weren't deployed; deploy with the Netlify CLI instead (`npm i -g netlify-cli`, then `netlify deploy --prod` in this folder).

## Fresh setup

1. Create a project at https://supabase.com/dashboard.
2. Run `supabase-setup.sql` in **SQL Editor**.
3. Copy your **Project URL** and **anon / publishable key** (Project Settings → API Keys) into `config.js`. Never use the `service_role` / secret key.
4. Deploy the folder at https://app.netlify.com/drop (or via Git, publish directory `.`, no build command).
5. Supabase → **Authentication → URL Configuration**: set **Site URL** to your Netlify URL and add `https://YOUR-SITE.netlify.app/**` to **Redirect URLs**.

## Email (confirmation & password reset)

Supabase's built-in email sender only delivers to your own team's addresses and is heavily rate limited. To let other people sign up and reset passwords, either:
- set up your own SMTP in **Authentication → Emails → SMTP Settings**, or
- turn off **Confirm email** in **Authentication → Sign In / Providers → Email** (sign-ups then work instantly, but password reset emails still need SMTP).

## Test checklist

- Sign up, log in, log out
- Upload by button and by drag & drop; watch the storage meter change
- Create a folder, upload into it, move a file into and out of it, rename both
- Delete a folder that contains files — they disappear and storage goes down
- Create a share link and open it in a private window
- Log in as a second account and confirm you can't see the first account's files

## Notes and limits

- The storage meter counts *your* account's files. Supabase's free 1 GB is shared by the whole project, so if several people use the site, check **Organization → Usage** in Supabase too.
- Backblaze's free 10 GB (and free downloads up to 3× what you store each month) is reserved for the owner accounts in `ownerEmails`; everyone else stores files in Supabase, whose free 1 GB is shared by all of them together. Check Backblaze's current free-tier terms.
- Share links for files on Backblaze open in the browser (images and videos play) and may keep the stored file name instead of forcing a download; the Download button always saves the real name. Netlify's free plan also limits function calls (each upload and each batch of thumbnails is one call).
- Share links are signed URLs: anyone with the link can download until it expires, and they can't be revoked early.
- Deleting a file or folder is permanent.
- **Fast previews:** the first time a big photo, PDF or song is shown (or right when you upload it) the browser makes a small preview image (about 720 px, usually 20–80 KB) and stores it next to the file. After that every card loads only that tiny image; the full-size file is downloaded only when you open it. Existing files get their preview automatically the first time they scroll into view (one full download each, once). Previews aren't counted in the storage meter and are deleted together with their file.
- Photos under 200 KB, and videos, are shown directly. PDFs over 25 MB keep their PDF logo. HEIC/TIFF previews only appear in Safari (other browsers can't read them); the file itself is always safe to download.
- iPhones don't let websites change audio volume, so there the volume slider is hidden (use the phone's buttons) and songs follow each other without crossfade. On computers and Android the crossfade is about 3 s at the end of a song and a short blend when you skip.
- PDF viewing uses PDF.js (Mozilla, Apache-2.0), shipped inside the `vendor/` folder — keep that folder when you deploy.
- Videos play only if the visitor's browser supports the format (MP4/H.264 and WebM are safest); otherwise the viewer offers a download.
- Dragging a whole folder from your computer isn't supported; create the folder here and drop its files in.
- Supabase JS loads from jsDelivr and the Inter font from Google Fonts.
