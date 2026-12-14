import cors from 'cors';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { networkInterfaces } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import multer from 'multer';
import QRCode from 'qrcode';
import { openDatabase } from './db.mjs';
import { createAuth } from './auth.mjs';
import { startTunnel } from './tunnel.mjs';
import {
  BackgroundError, DEFAULT_CHECK_MODEL, DEFAULT_MODEL, PROMPT_VERSION as BACKGROUND_PROMPT_VERSION,
  createBackgrounds,
} from './backgrounds.mjs';
import { PROMPT_VERSION as AVATAR_PROMPT_VERSION, createAvatars } from './avatars.mjs';
import { createCacheSync } from './cacheSync.mjs';
import {
  ENV_FIELDS, applyToProcessEnv, parseEnv, pickEditable, readEnvFile, writeEnvFile,
} from './env-file.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.join(__dirname, '..');

function loadLocalEnv() {
  const envPath = path.join(ROOT_DIR, '.env');
  if (!fs.existsSync(envPath)) return;

  for (const [key, value] of Object.entries(parseEnv(fs.readFileSync(envPath, 'utf-8')))) {
    if (!(key in process.env)) process.env[key] = value;
  }
}

loadLocalEnv();

/**
 * The operator's own settings file, and where it lives.
 *
 * A packaged booth has no source tree to edit, so Settings writes this one
 * instead. It sits in the data folder as it stands *before* anything in it is
 * read — otherwise editing `STORAGE_DIR` would move the file that defines
 * `STORAGE_DIR`, and the next launch would not find its own settings.
 *
 * Present, it wins outright, including over the source-tree `.env`: clearing a
 * password in Settings has to actually clear it, not fall back to whatever the
 * repository shipped. Absent, nothing is touched, so a checkout keeps behaving
 * exactly as it did before this file existed.
 */
const SETTINGS_ENV_FILE = path.join(
  process.env.STORAGE_DIR ? path.resolve(process.env.STORAGE_DIR) : path.join(ROOT_DIR, 'data'),
  '.env',
);
if (fs.existsSync(SETTINGS_ENV_FILE)) applyToProcessEnv(readEnvFile(SETTINGS_ENV_FILE));

/**
 * What the boot-time settings were when this process started.
 *
 * Ports and paths are read once, on the way up. Keeping the values they were
 * read at is what lets Settings say "restart to apply" only when it is true,
 * rather than warning about a restart after every save.
 */
const BOOT_ENV = Object.fromEntries(
  ENV_FIELDS.filter(f => f.restart).map(f => [f.key, process.env[f.key] ?? '']),
);

const app = express();
const port = Number.parseInt(process.env.PORT ?? '3001', 10);
const frontendPort = Number.parseInt(process.env.FRONTEND_PORT ?? '5173', 10);
const ACCEPTED_MIME = new Set(['image/jpeg', 'image/png', 'image/webp']);
// Generous, because captures are now sized from the camera rather than a
// fixed artboard: a 4K webcam writes a ~4600px JPEG, which 10 MB would reject
// and the guest would watch the upload fail after the shutter had already gone.
const MAX_BYTES = 64 * 1024 * 1024;
// How long a photo is kept, from the moment its QR code goes up, when Settings
// has never said (`photoMinutes`). Then the photo is deleted: the guest's link,
// the row and the copy in the photo folder all go together.
const DEFAULT_PHOTO_MINUTES = 10;

const hasExpired = (expiresAt) => Date.now() > new Date(expiresAt).getTime();

/**
 * Whether a photo's time is up. A photo the guest let us keep never lapses:
 * it stays, link and all, until they untick the box or the operator deletes it.
 */
const hasLapsed = (photo) => !photo.keptAt && hasExpired(photo.expiresAt);

// One SQLite file holds photos, uploaded frames, and every setting.
const DATA_DIR = process.env.STORAGE_DIR
  ? path.resolve(process.env.STORAGE_DIR)
  : path.join(ROOT_DIR, 'data');
const store = openDatabase(DATA_DIR);

/**
 * Typed backgrounds and avatars, kept by prompt so the same words are only
 * paid for once.
 *
 * Run from a checkout, the booth keeps them in `cache/`, which is committed,
 * and commits and pushes each new one: every checkout of open-house then has
 * them, and the same words load at once on any laptop. Each prompt version
 * has its own folder there, so nothing made under older instructions is
 * mixed in. A packaged app cannot write inside itself, so it keeps new ones
 * in its data folder and only reads the ones it was built with.
 */
const IN_CHECKOUT = fs.existsSync(path.join(ROOT_DIR, '.git'));
const cacheSync = IN_CHECKOUT ? createCacheSync({ root: ROOT_DIR, dir: 'cache' }) : null;
function typedCache(kind, version) {
  const shared = path.join(ROOT_DIR, 'cache', kind, `v${version}`);
  return IN_CHECKOUT
    ? [shared, { onKept: cacheSync.kept }]
    : [path.join(DATA_DIR, kind), { also: [shared] }];
}
const backgrounds = createBackgrounds(...typedCache('backgrounds', BACKGROUND_PROMPT_VERSION));
const avatars = createAvatars(...typedCache('avatars', AVATAR_PROMPT_VERSION));

/**
 * The organiser's own copy of the event, as ordinary files.
 *
 * The database is the guest-facing side: rows there carry the QR link, which
 * lapses on its own. These files are the archive, and no clock touches them —
 * the whole point is that the folder still holds the event's photos after
 * every download link has expired. Only an explicit delete removes one, and
 * it removes both copies at once so the gallery and the folder cannot drift.
 */
const PHOTOS_DIR = path.join(DATA_DIR, 'photos');
fs.mkdirSync(PHOTOS_DIR, { recursive: true });
// The booth password gates the interface. A photo is open to whoever holds its
// link: the token is a random UUID, so it cannot be guessed.
const auth = createAuth(store.kv);
const booth = auth.requireAuth('booth');

// Discovered at boot when the tunnel comes up; QR codes read it live.
let tunnelOrigin = null;

// When a production build exists we serve it from this same process, so the
// kiosk and the phone download page share one origin.
const DIST_DIR = path.join(ROOT_DIR, 'dist');
const SERVES_FRONTEND = fs.existsSync(path.join(DIST_DIR, 'index.html'));

// Prefix of every file this booth writes to the archive folder, and of every
// photo a guest downloads.
const ARCHIVE_PREFIX = 'open-house-';

function extForMime(mimeType) {
  return mimeType === 'image/png' ? 'png' : mimeType === 'image/webp' ? 'webp' : 'jpg';
}

/** Local wall-clock stamp, YYYYMMDD-HHmmss — the folder sorts by time. */
function fileStamp(date) {
  const p = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${p(date.getMonth() + 1)}${p(date.getDate())}`
    + `-${p(date.getHours())}${p(date.getMinutes())}${p(date.getSeconds())}`;
}

/** The archive name for a photo in the folder on this laptop. */
function archiveFileName(token, mimeType, createdAt) {
  return `${ARCHIVE_PREFIX}${fileStamp(createdAt)}-${token.slice(0, 8)}.${extForMime(mimeType)}`;
}

/**
 * Write the archive copy. Never throws: a full disk or a locked folder must
 * not cost the guest their QR code, which is the part they are standing there
 * waiting for.
 */
function archivePhoto(token, mimeType, bytes, createdAt) {
  const name = archiveFileName(token, mimeType, createdAt);
  try {
    fs.writeFileSync(path.join(PHOTOS_DIR, name), bytes);
  } catch (err) {
    console.error(`  Could not archive ${name}: ${err.message}`);
  }
}

function getLocalNetworkIP() {
  const nets = networkInterfaces();
  for (const addresses of Object.values(nets)) {
    if (!addresses) continue;
    for (const addr of addresses) {
      if (addr.family === 'IPv4' && !addr.internal) return addr.address;
    }
  }
  return 'localhost';
}

/**
 * The origin baked into QR codes. Guests scan on mobile data, not the venue
 * Wi-Fi, so this can never be localhost and a LAN address is only a last
 * resort.
 *
 * 1. PUBLIC_URL      — explicit override, unless it is this laptop (below).
 * 2. Cloudflare tunnel — the normal case for the local app.
 * 3. LAN IP          — same-network fallback when no tunnel came up.
 */
function getPublicOrigin() {
  const fixed = fixedPublicUrl();
  if (fixed) return fixed;
  if (tunnelOrigin) return tunnelOrigin;
  return `http://${getLocalNetworkIP()}:${SERVES_FRONTEND ? port : frontendPort}`;
}

/** Whether an address names this machine itself, which no phone can reach. */
function isLoopback(url) {
  try {
    const host = new URL(url).hostname.replace(/^\[|\]$/g, '');
    return host === 'localhost' || host.endsWith('.localhost') || host === '::1' || /^127\./.test(host);
  } catch {
    return false;
  }
}

/**
 * PUBLIC_URL, when it is somewhere a phone can reach. One pointing at this
 * laptop (localhost) once turned the tunnel off for a test and stayed there,
 * and every QR code after it pointed at a page no guest could open; so such a
 * value is set aside, with a warning at start-up, and the tunnel opens as if
 * it were empty.
 */
function fixedPublicUrl() {
  const raw = (process.env.PUBLIC_URL ?? '').trim();
  if (!raw || isLoopback(raw)) return null;
  return raw.replace(/\/$/, '');
}

function url(pathname) {
  return `${getPublicOrigin()}${pathname}`;
}

function downloadUrl(token) {
  return url(`/download/${encodeURIComponent(token)}`);
}

function qrUrl(token) {
  return url(`/api/qr/${encodeURIComponent(token)}`);
}

function sharePreviewUrl(token) {
  return url(`/api/share/${encodeURIComponent(token)}`);
}

function linkedInShareUrl(token) {
  return `https://www.linkedin.com/sharing/share-offsite/?url=${encodeURIComponent(sharePreviewUrl(token))}`;
}

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_BYTES },
});

function validateImage(req, res, next) {
  if (!req.file) return res.status(400).json({ error: 'Missing required field: file' });

  if (!ACCEPTED_MIME.has(req.file.mimetype)) {
    return res.status(400).json({ error: `Unsupported file type: ${req.file.mimetype}` });
  }

  return next();
}

app.use(cors({ origin: true }));
app.use(express.json());

app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    publicOrigin: getPublicOrigin(),
  });
});

// ── Passwords ────────────────────────────────────────────────────────────────
// See server/auth.mjs for the model. Status and login are open by necessity.
// There is no route for changing the password: it is set on the Environment
// tab, which writes the settings file.

app.get('/api/auth/status', auth.status);
app.post('/api/auth/login', auth.login);
app.post('/api/auth/logout', auth.logout);

// ── Settings file ────────────────────────────────────────────────────────────
// The booth runs as an app on a laptop, so the operator *is* the deployment.
// Everything that used to require editing a file beside the source is editable
// here instead; see server/env-file.mjs for where it is written and why.

/** The file's current contents, plus what the interface needs to draw it. */
function envPayload() {
  const saved = readEnvFile(SETTINGS_ENV_FILE);
  const values = Object.fromEntries(
    ENV_FIELDS.map(f => [f.key, saved[f.key] ?? process.env[f.key] ?? '']),
  );

  return {
    file: SETTINGS_ENV_FILE,
    fields: ENV_FIELDS,
    values,
    // Which boot-time values no longer match the ones this process started
    // with. Compared against the effective value rather than the file's, or a
    // booth with no file yet would report every default as a pending change
    // and warn about a restart that would do nothing.
    pendingRestart: ENV_FIELDS
      .filter(f => f.restart && values[f.key] !== (BOOT_ENV[f.key] ?? ''))
      .map(f => f.key),
  };
}

app.get('/api/settings/env', booth, (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json(envPayload());
});

app.put('/api/settings/env', booth, (req, res) => {
  /**
   * Merged over what is already saved, never straight from the request.
   *
   * The card sends every field, so a plain replace looked equivalent — but it
   * makes a short request destructive: a save carrying only a few keys once
   * dropped BOOTH_PASSWORD from the file and from the environment, and the
   * booth came back with no gate at all. An omitted key now means "leave it
   * alone", while a key sent empty still clears it, which is what the card
   * does when an operator empties a box.
   */
  const values = { ...readEnvFile(SETTINGS_ENV_FILE), ...pickEditable(req.body?.values) };

  const portValue = values.PORT;
  if (portValue && !(Number.isInteger(Number(portValue)) && Number(portValue) > 0 && Number(portValue) < 65536)) {
    return res.status(400).json({ error: 'Port must be a whole number between 1 and 65535.' });
  }

  if (values.PUBLIC_URL && !/^https?:\/\//i.test(values.PUBLIC_URL)) {
    return res.status(400).json({ error: 'Public URL must start with http:// or https://' });
  }
  if (values.PUBLIC_URL && isLoopback(values.PUBLIC_URL)) {
    return res.status(400).json({
      error: 'Phones cannot reach this laptop at localhost. Leave Public URL empty to use the Cloudflare tunnel.',
    });
  }

  try {
    writeEnvFile(SETTINGS_ENV_FILE, values);
  } catch (err) {
    return res.status(500).json({ error: `Could not write ${SETTINGS_ENV_FILE}: ${err.message}` });
  }

  // The live half: the public origin is read per request, and the password
  // is re-hashed here rather than at the next launch. Ports and paths cannot
  // follow, which is what `pendingRestart` in the payload tells the operator.
  applyToProcessEnv(values);
  auth.reloadFromEnv();

  return res.json(envPayload());
});

app.post('/api/photos', booth, upload.single('file'), validateImage, (_req, res) => {
  res.status(201).json({
    id: crypto.randomUUID(),
    url: '/api/photos/preview',
    createdAt: new Date().toISOString(),
  });
});

app.post('/api/photos/composed', booth, upload.single('file'), validateImage, async (req, res, next) => {
  try {
    const token = crypto.randomUUID();
    const photoDownloadUrl = downloadUrl(token);

    const qrBuffer = await QRCode.toBuffer(photoDownloadUrl, {
      width: 512,
      margin: 2,
      color: { dark: '#18181b', light: '#FFFFFF' },
    });

    const createdAt = new Date();
    const expiresAt = photoExpiresAt(createdAt);
    store.photos.put({
      token,
      mime: req.file.mimetype,
      bytes: req.file.buffer,
      qr: qrBuffer,
      createdAt: createdAt.toISOString(),
      expiresAt,
    });

    // Second copy, on disk, for the gallery's "Open folder"; it goes when the
    // row does.
    archivePhoto(token, req.file.mimetype, req.file.buffer, createdAt);
    deleteWhenDue(token, expiresAt);

    res.status(201).json({
      token,
      downloadUrl: photoDownloadUrl,
      qrUrl: qrUrl(token),
      linkedInShareUrl: linkedInShareUrl(token),
      expiresAt,
    });
  } catch (err) {
    next(err);
  }
});

/**
 * A lapsed link is the guest's problem, never the operator's.
 *
 * Both routes below admit two kinds of caller: the guest who scanned the QR,
 * who needs no password, and the operator paging through the gallery, who is
 * signed in to the booth. Expiry and deletion are moments apart (see
 * `deleteWhenDue`); in between, the guest gets a plain 410 while the booth is
 * waved through on the same URL. Returns a truthy reason when the request must
 * be refused.
 */
function expiredForGuest(req, photo) {
  if (!hasLapsed(photo)) return false;
  return !auth.isAuthed(req, 'booth');
}

const GONE = { error: 'This photo is no longer available: the booth deletes photos a few minutes after they are taken.' };

app.get('/api/download/:token', (req, res) => {
  const photo = store.photos.get(req.params.token);
  if (!photo) return res.status(404).json({ error: 'Photo not found' });
  if (expiredForGuest(req, photo)) return res.status(410).json(GONE);

  const ext = `.${extForMime(photo.mime)}`;
  res.setHeader('Content-Type', photo.mime);
  // A timestamped name, so a guest saving several photos ends up with several
  // files rather than "dsac-photo (3).jpg". Taken from when the photo was
  // shot, so the download matches the name in the archive folder.
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="${ARCHIVE_PREFIX}photo-${fileStamp(new Date(photo.createdAt))}${ext}"`,
  );
  res.setHeader('Cache-Control', 'private, max-age=86400');
  return res.send(photo.bytes);
});

app.get('/api/preview/:token', (req, res) => {
  const photo = store.photos.get(req.params.token);
  if (!photo) return res.status(404).json({ error: 'Photo not found' });
  if (expiredForGuest(req, photo)) return res.status(410).json(GONE);

  res.setHeader('Content-Type', photo.mime);
  res.setHeader('Cache-Control', 'public, max-age=86400');
  return res.send(photo.bytes);
});

// The QR code *is* the link, so it lapses with it — though in practice the
// booth gate means only an operator ever gets this far.
app.get('/api/qr/:token', booth, (req, res) => {
  const photo = store.photos.get(req.params.token);
  if (!photo?.qr) return res.status(404).json({ error: 'QR code not found' });
  if (expiredForGuest(req, photo)) return res.status(410).json(GONE);

  res.setHeader('Content-Type', 'image/png');
  res.setHeader('Cache-Control', 'public, max-age=86400');
  return res.send(photo.qr);
});

/**
 * The whole event, newest first — lapsed links included.
 *
 * Nothing is filtered out here: a lapsed link does not remove a photo, so a
 * gallery that hid expired rows would be hiding pictures that still exist.
 * `expired` is the flag the UI marks them with. The limit is generous because
 * this is the only view of the event the operator has.
 */
app.get('/api/photos/recent', booth, (_req, res) => {
  res.json({
    photos: store.photos.recent(200).map(p => ({
      token: p.token,
      createdAt: p.createdAt,
      expiresAt: p.expiresAt,
      expired: hasLapsed(p),
      kept: Boolean(p.keptAt),
      src: `/api/preview/${encodeURIComponent(p.token)}`,
    })),
  });
});

/**
 * Keeping a photo: the box on the guest's download page.
 *
 * Open like the download itself, because holding the link is what makes
 * someone the guest. Ticked, the photo is kept: it is no longer deleted when
 * its time is up, and it goes on the photo wall. Unticked, it goes back to
 * being deleted on time, and at once if that time has already passed, because
 * unticking is the guest taking back their permission.
 *
 * Only while the link works: once a photo nobody kept has lapsed, the guest
 * has nothing left to tick.
 */
app.get('/api/keep/:token', (req, res) => {
  const photo = store.photos.get(req.params.token);
  if (!photo) return res.status(404).json({ error: 'Photo not found' });
  if (expiredForGuest(req, photo)) return res.status(410).json(GONE);
  res.setHeader('Cache-Control', 'no-store');
  return res.json({ kept: Boolean(photo.keptAt) });
});

app.put('/api/keep/:token', (req, res) => {
  const { token } = req.params;
  const photo = store.photos.get(token);
  if (!photo) return res.status(404).json({ error: 'Photo not found' });
  if (expiredForGuest(req, photo)) return res.status(410).json(GONE);
  if (typeof req.body?.keep !== 'boolean') {
    return res.status(400).json({ error: 'Send { "keep": true } or { "keep": false }.' });
  }

  res.setHeader('Cache-Control', 'no-store');
  if (req.body.keep) {
    if (!photo.keptAt) store.photos.setKept(token, new Date().toISOString());
    return res.json({ kept: true });
  }

  store.photos.setKept(token, null);
  if (hasExpired(photo.expiresAt)) {
    deletePhoto(token);
    store.compact();
    return res.json({ kept: false, deleted: true });
  }
  return res.json({ kept: false });
});

/**
 * The photo wall: every photo a guest let us keep, oldest first so a new one
 * joins the end and the wall does not reshuffle. Behind the booth password
 * like the gallery, since it is the operator who puts it up on a screen.
 */
app.get('/api/wall', booth, (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    photos: store.photos.kept().map(p => ({
      token: p.token,
      keptAt: p.keptAt,
      src: `/api/preview/${encodeURIComponent(p.token)}`,
    })),
  });
});

/**
 * Delete one photo, for good — the row, and the archive file beside it.
 *
 * Two callers want this: the operator's delete button below, and the hourly
 * gallery sweep near the bottom of this file. It lives in one function so the
 * two can never drift into deleting different halves of a photo.
 *
 * Row first, then the file: the row is the copy guests and the gallery reach,
 * so losing it is what "deleted" means, and a stranded file is a folder the
 * operator can see and clear themselves. The file half therefore never throws.
 *
 * The archive name embeds a capture timestamp we no longer have in hand, so
 * the file is found by scanning the folder for the token fragment the name
 * ends with. A booth's folder holds an event's worth of photos, not a
 * library's, so a readdir is cheaper than storing the name to avoid it.
 */
function deletePhoto(token) {
  store.photos.delete(token);

  const suffix = `-${token.slice(0, 8)}.`;
  try {
    for (const name of fs.readdirSync(PHOTOS_DIR)) {
      if (name.startsWith(ARCHIVE_PREFIX) && name.includes(suffix)) {
        fs.rmSync(path.join(PHOTOS_DIR, name), { force: true });
      }
    }
  } catch (err) {
    console.error(`  Could not remove the archive copy of ${token}: ${err.message}`);
  }
}

app.delete('/api/photos/:token', booth, (req, res) => {
  const { token } = req.params;
  if (!store.photos.get(token)) return res.status(404).json({ error: 'Photo not found' });

  deletePhoto(token);
  return res.status(204).end();
});

/**
 * Reveal the archive folder in the desktop's own file manager.
 *
 * This opens a window on the machine running the server — which is the kiosk
 * itself, sitting right in front of the organiser, so "open the folder" means
 * what it says. Detached and unwatched: the file manager outlives the request
 * and the booth never waits on it.
 */
app.post('/api/gallery/open-folder', booth, (_req, res) => {
  fs.mkdirSync(PHOTOS_DIR, { recursive: true });

  const opener = process.platform === 'darwin' ? 'open'
    : process.platform === 'win32' ? 'explorer'
    : 'xdg-open';

  try {
    const child = spawn(opener, [PHOTOS_DIR], { detached: true, stdio: 'ignore' });
    // explorer.exe exits non-zero even when it worked, so errors from the
    // child are not worth reporting; only a failure to launch at all is.
    child.on('error', err => console.error(`  Could not open ${PHOTOS_DIR}: ${err.message}`));
    child.unref();
  } catch (err) {
    return res.status(500).json({ error: `Could not open the folder: ${err.message}` });
  }

  return res.json({ ok: true, dir: PHOTOS_DIR });
});

// ── Capture settings ─────────────────────────────────────────────────────────
// Timer and image adjustments live in Settings now, so the kiosk reads them
// from here rather than owning them.

const DEFAULT_CAPTURE_SETTINGS = {
  timerSecs: 3,
  // The doodle frame is the only one Open House ships.
  selectedFrameId: 'spoh27',
  filters: { brightness: 100, contrast: 100, saturation: 100, hue: 0 },
  eventName: 'Open House',
  // Empty means whatever day the photo is taken. Set it only when the
  // booth runs on a different day from the event it is stamping.
  eventDate: '',
  // Print the event name and date on photos. Off leaves the frame as drawn.
  printCaption: true,
  // Empty means the browser's default camera. A booth with an external webcam
  // should point this at it — see the Camera card in Settings.
  cameraDeviceId: '',
  // Which part of the camera to photograph. Off means the whole scene; the
  // region is kept either way so switching back does not lose the framing.
  cropEnabled: false,
  crop: { x: 0, y: 0, w: 1, h: 1 },
  // How long a photo is kept after its QR code goes up, in minutes. Then it is
  // deleted — link, gallery entry and the file in the photo folder.
  photoMinutes: DEFAULT_PHOTO_MINUTES,
  // How the room behind the guests is taken away: 'off', 'key' (a green
  // screen, keyed by colour) or 'segment' (no screen; a model finds the
  // people). Open House launches on 'segment', so guests start in front of
  // the SP campus background.
  bgRemoval: 'segment',
  chromaKey: { colour: '#00b140', tolerance: 0.35, softness: 0.25, spill: 0.7 },
  // Re-cut the people with a matting model at the shutter, for cleaner edges
  // than the live segmenter gives. Segmentation only.
  edgeCleanup: false,
  // When the empty green screen was last captured; empty means never. The
  // kiosk refetches the plate whenever this changes.
  cleanPlateAt: '',
  // Let guests type a background for an image model to draw. Only does
  // anything once OPENROUTER_API_KEY is set; this is the way to turn it off
  // without deleting the key.
  promptBackgrounds: true,
  // Let guests type an avatar, drawn the same way and pinned to their face.
  promptAvatars: true,
  // Only the group at the front gets avatars and, with no green screen, is
  // cut out; people further back are left alone. Judged by face size.
  focusFront: true,
  // Where "the front" ends, in metres from the camera (roughly; it is judged
  // by face size). Set at the venue from Settings by measuring.
  frontLineM: 2,
  // How many people are posing: at most this many, the nearest, get in. 0 for
  // no limit.
  maxPeople: 0,
  // The correction that makes face distances true metres for this camera,
  // from calibrating in Settings. 1 until calibrated.
  distanceScale: 1,
  // A frame-rate readout beside the stage, for judging the laptop. Off, so
  // guests never see it unless the operator asks for it.
  showFps: false,
  // Debug boxes round the faces on the Settings preview (never the guests'
  // screen), off until wanted.
  showFaceBoxes: false,
};

/** The photo lifetime as Settings has it right now, in minutes. */
function photoMinutes() {
  const stored = store.kv.get('captureSettings', {});
  const minutes = Number(stored?.photoMinutes ?? DEFAULT_PHOTO_MINUTES);
  return Number.isFinite(minutes) && minutes > 0 ? minutes : DEFAULT_PHOTO_MINUTES;
}

/**
 * When a photo taken now is deleted, read from the setting as it stands at
 * this moment, so an operator who changes it mid-event means the next photo.
 */
function photoExpiresAt(createdAt) {
  return new Date(createdAt.getTime() + photoMinutes() * 60 * 1000).toISOString();
}

app.get('/api/settings/capture', booth, (_req, res) => {
  res.json({ settings: store.kv.get('captureSettings', DEFAULT_CAPTURE_SETTINGS) });
});

app.put('/api/settings/capture', booth, (req, res) => {
  const incoming = req.body?.settings ?? req.body;
  if (!incoming || typeof incoming !== 'object') {
    return res.status(400).json({ error: 'Expected a settings object' });
  }
  // Layer the stored settings between the defaults and the write. A client
  // running an older bundle sends the fields it knows about; without this, a
  // stale settings page (or a second window that has not been reloaded) would
  // silently wipe every field added since it loaded.
  const stored = store.kv.get('captureSettings', {});
  const merged = { ...DEFAULT_CAPTURE_SETTINGS, ...stored, ...incoming };
  store.kv.set('captureSettings', merged);
  // The capture screen reads them again when it is next shown.
  return res.json({ settings: merged });
});

// ── Typed backgrounds ────────────────────────────────────────────────────────
// See server/backgrounds.mjs. The key is read per request, so saving it on the
// Environment tab turns typing on without a restart.

function typedBackgroundsOn() {
  const settings = store.kv.get('captureSettings', DEFAULT_CAPTURE_SETTINGS);
  return Boolean(process.env.OPENROUTER_API_KEY) && settings.promptBackgrounds !== false;
}

app.get('/api/backgrounds/status', booth, (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    available: typedBackgroundsOn(),
    configured: Boolean(process.env.OPENROUTER_API_KEY),
    model: process.env.OPENROUTER_IMAGE_MODEL || DEFAULT_MODEL,
  });
});

const BACKGROUND_STATUS = {
  'not-configured': 503, empty: 400, blocked: 422, refused: 422, busy: 429, failed: 502,
};

app.post('/api/backgrounds/generate', booth, async (req, res, next) => {
  if (!typedBackgroundsOn()) {
    return res.status(503).json({
      code: 'not-configured', error: 'Typed backgrounds are not set up on this booth.',
    });
  }
  try {
    const image = await backgrounds.generate(req.body?.text, {
      apiKey: process.env.OPENROUTER_API_KEY,
      model: process.env.OPENROUTER_IMAGE_MODEL || DEFAULT_MODEL,
      checkModel: process.env.OPENROUTER_CHECK_MODEL || DEFAULT_CHECK_MODEL,
      // How many are posing, as set on the capture screen or in Settings, so
      // the picture leaves room for that many. 0 when nobody has said.
      people: Number(store.kv.get('captureSettings', {})?.maxPeople ?? 0),
    });
    res.setHeader('Content-Type', image.mime);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Background-Cached', image.cached ? '1' : '0');
    return res.send(image.bytes);
  } catch (err) {
    if (err instanceof BackgroundError) {
      return res.status(BACKGROUND_STATUS[err.code] ?? 500).json({ code: err.code, error: err.message });
    }
    return next(err);
  }
});

// ── Typed avatars ────────────────────────────────────────────────────────────
// See server/avatars.mjs. The picture comes back on its flat colour; where it
// goes on the face comes back in headers, for the capture screen to pin it by.

function typedAvatarsOn() {
  const settings = store.kv.get('captureSettings', DEFAULT_CAPTURE_SETTINGS);
  return Boolean(process.env.OPENROUTER_API_KEY) && settings.promptAvatars !== false;
}

app.get('/api/avatars/status', booth, (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({ available: typedAvatarsOn(), configured: Boolean(process.env.OPENROUTER_API_KEY) });
});

app.post('/api/avatars/generate', booth, async (req, res, next) => {
  if (!typedAvatarsOn()) {
    return res.status(503).json({
      code: 'not-configured', error: 'Typed avatars are not set up on this booth.',
    });
  }
  try {
    const avatar = await avatars.generate(req.body?.text, {
      apiKey: process.env.OPENROUTER_API_KEY,
      model: process.env.OPENROUTER_IMAGE_MODEL || DEFAULT_MODEL,
      checkModel: process.env.OPENROUTER_CHECK_MODEL || DEFAULT_CHECK_MODEL,
    });
    res.setHeader('Content-Type', avatar.mime);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Avatar-Cached', avatar.cached ? '1' : '0');
    res.setHeader('X-Avatar-Where', avatar.where);
    res.setHeader('X-Avatar-Size', avatar.size);
    if (avatar.fit) res.setHeader('X-Avatar-Fit', JSON.stringify(avatar.fit));
    return res.send(avatar.bytes);
  } catch (err) {
    if (err instanceof BackgroundError) {
      return res.status(BACKGROUND_STATUS[err.code] ?? 500).json({ code: err.code, error: err.message });
    }
    return next(err);
  }
});

// ── Clean plate ──────────────────────────────────────────────────────────────
// One frame of the empty green screen, taken at setup. The keyer compares each
// pixel of the live camera with the same spot on it, which is what lets an
// unevenly lit screen key cleanly. A PNG, because a lossy copy of the screen
// would add noise to the very thing being compared against.

const CLEAN_PLATE_FILE = path.join(DATA_DIR, 'clean-plate.png');

/**
 * Record when the plate changed. The capture screen fetches the plate again
 * when it next reads its settings and sees the new time.
 */
function touchCleanPlate(at) {
  const stored = store.kv.get('captureSettings', {});
  const merged = { ...DEFAULT_CAPTURE_SETTINGS, ...stored, cleanPlateAt: at };
  store.kv.set('captureSettings', merged);
  return merged;
}

app.get('/api/settings/clean-plate', booth, (_req, res) => {
  if (!fs.existsSync(CLEAN_PLATE_FILE)) return res.status(404).json({ error: 'No clean plate' });
  res.setHeader('Cache-Control', 'no-store');
  return res.sendFile(path.basename(CLEAN_PLATE_FILE), { root: DATA_DIR });
});

app.put('/api/settings/clean-plate', booth, upload.single('file'), validateImage, (req, res) => {
  if (req.file.mimetype !== 'image/png') {
    return res.status(400).json({ error: 'The clean plate must be a PNG.' });
  }
  try {
    fs.writeFileSync(CLEAN_PLATE_FILE, req.file.buffer);
  } catch (err) {
    return res.status(500).json({ error: `Could not save the clean plate: ${err.message}` });
  }
  return res.json({ settings: touchCleanPlate(new Date().toISOString()) });
});

app.delete('/api/settings/clean-plate', booth, (_req, res) => {
  fs.rmSync(CLEAN_PLATE_FILE, { force: true });
  return res.json({ settings: touchCleanPlate('') });
});

/**
 * Named capture presets — a whole camera setup saved under a name, so an
 * operator can flip between "morning booth" and "evening booth" without
 * rebuilding crop, look and countdown by hand.
 *
 * The settings blob is stored verbatim and never inspected here: whatever
 * fields capture settings grow, a preset carries them along for free.
 */
const MAX_PRESETS = 20;
const MAX_PRESET_NAME = 40;

app.get('/api/settings/presets', booth, (_req, res) => {
  res.json({ presets: store.kv.get('capturePresets', []) });
});

app.put('/api/settings/presets', booth, (req, res) => {
  const incoming = req.body?.presets ?? req.body;
  if (!Array.isArray(incoming)) {
    return res.status(400).json({ error: 'Expected a presets array' });
  }

  // Replace the whole list, like frame settings — the client always holds the
  // full set, so there is no partial update to reconcile.
  const presets = incoming.slice(0, MAX_PRESETS).map(p => ({
    id: String(p?.id ?? crypto.randomUUID()),
    name: String(p?.name ?? 'Preset').slice(0, MAX_PRESET_NAME),
    createdAt: String(p?.createdAt ?? new Date().toISOString()),
    settings: p?.settings && typeof p.settings === 'object' ? p.settings : {},
  }));

  store.kv.set('capturePresets', presets);
  return res.json({ presets });
});

// ── Frame catalogue ──────────────────────────────────────────────────────────

app.get('/api/frames', booth, (_req, res) => {
  res.json({
    settings: store.frames.getSettings(),
    custom: store.frames.listCustom().map(f => ({
      ...f,
      src: `/api/frames/${encodeURIComponent(f.id)}/image`,
    })),
  });
});

app.put('/api/frames/settings', booth, (req, res) => {
  if (!req.body || typeof req.body !== 'object') {
    return res.status(400).json({ error: 'Expected a settings object' });
  }
  const settings = store.frames.setSettings(req.body.settings ?? req.body);
  return res.json({ settings });
});

app.post('/api/frames', booth, upload.single('file'), validateImage, (req, res, next) => {
  try {
    let dateStamp = null;
    if (req.body?.dateStamp) {
      try { dateStamp = JSON.parse(req.body.dateStamp); } catch { dateStamp = null; }
    }
    const frame = store.frames.addCustom({
      bytes: req.file.buffer,
      mimeType: req.file.mimetype,
      label: req.body?.label,
      dateStamp,
    });
    return res.status(201).json({
      ...frame,
      src: `/api/frames/${encodeURIComponent(frame.id)}/image`,
    });
  } catch (err) {
    return next(err);
  }
});

app.patch('/api/frames/:id', booth, (req, res) => {
  const frame = store.frames.updateCustom(req.params.id, req.body ?? {});
  if (!frame) return res.status(404).json({ error: 'Frame not found' });
  return res.json(frame);
});

app.delete('/api/frames/:id', booth, (req, res) => {
  if (!store.frames.removeCustom(req.params.id)) {
    return res.status(404).json({ error: 'Frame not found (built-in frames cannot be deleted)' });
  }
  return res.status(204).end();
});

app.get('/api/frames/:id/image', booth, (req, res) => {
  const image = store.frames.image(req.params.id);
  if (!image) return res.status(404).json({ error: 'Frame image not found' });

  res.setHeader('Content-Type', image.mimeType);
  res.setHeader('Cache-Control', 'public, max-age=300');
  return res.send(image.buffer);
});

/**
 * The photo, for a social crawler.
 *
 * Open to the world like the download itself, because LinkedIn's crawler has
 * no cookie to send. Link expiry applies with no exception for the operator,
 * so a lapsed link leaks nothing.
 */
app.get('/api/share/:token/image', (req, res) => {
  const photo = store.photos.get(req.params.token);
  if (!photo) return res.status(404).json({ error: 'Photo not found' });
  if (hasLapsed(photo)) return res.status(410).json(GONE);

  res.setHeader('Content-Type', photo.mime);
  res.setHeader('Cache-Control', 'public, max-age=86400');
  return res.send(photo.bytes);
});

app.get('/api/share/:token', (req, res) => {
  const photo = store.photos.get(req.params.token);
  if (!photo) return res.status(404).send('Photo not found');
  if (expiredForGuest(req, photo)) return res.status(410).send(GONE.error);

  const eventName = store.kv.get('captureSettings', DEFAULT_CAPTURE_SETTINGS)?.eventName
    || DEFAULT_CAPTURE_SETTINGS.eventName;
  const safeTitle = `My photo from ${eventName}`;
  const safeDescription = `A photo from the ${eventName} photo booth.`;
  // The public copy: a crawler has no session.
  const imageHref = url(`/api/share/${encodeURIComponent(req.params.token)}/image`);
  const pageHref = sharePreviewUrl(req.params.token);
  const downloadHref = downloadUrl(req.params.token);

  res.type('html').send(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>${escapeHtml(safeTitle)}</title>
  <meta property="og:type" content="website">
  <meta property="og:title" content="${escapeHtml(safeTitle)}">
  <meta property="og:description" content="${escapeHtml(safeDescription)}">
  <meta property="og:image" content="${escapeHtml(imageHref)}">
  <meta property="og:url" content="${escapeHtml(pageHref)}">
  <meta name="twitter:card" content="summary_large_image">
  <meta http-equiv="refresh" content="0;url=${escapeHtml(downloadHref)}">
</head>
<body>
  <p><a href="${escapeHtml(downloadHref)}">Open photo</a></p>
</body>
</html>`);
});

// ── Frontend (production only) ───────────────────────────────────────────────
// Express 5 uses path-to-regexp v8, where a bare '*' route is a syntax error.
// Plain middleware sidesteps route parsing entirely and is version-proof.
if (SERVES_FRONTEND) {
  // Vite content-hashes everything under /assets, so those names change
  // whenever their contents do and they can be cached forever.
  app.use('/assets', express.static(path.join(DIST_DIR, 'assets'), {
    index: false, maxAge: '1y', immutable: true,
  }));

  // Everything else in dist/ was copied from public/ and keeps its name when
  // its contents change — the frame artwork above all. Caching those for a
  // year meant replacing a frame did nothing for any browser that had already
  // loaded the old one: it kept compositing yesterday's caption for a year
  // without ever asking the server. Revalidate instead; an ETag match is a
  // 304 with no body, so it stays cheap on the booth's own machine.
  app.use(express.static(DIST_DIR, { index: false, maxAge: 0, etag: true }));

  // index.html must never be cached or the kiosk keeps booting a stale build.

  app.use((req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    if (req.path.startsWith('/api/')) return next();
    res.setHeader('Cache-Control', 'no-store');
    // Relative to a root, not as one absolute path: `send` refuses any path
    // with a dot-folder in it, so a booth checked out under one (a worktree
    // in .claude/, say) served nothing but 404s.
    return res.sendFile('index.html', { root: DIST_DIR });
  });
}

app.use((err, _req, res, next) => {
  if (!err) return next();

  if (err instanceof multer.MulterError && err.code === 'LIMIT_FILE_SIZE') {
    return res.status(400).json({ error: `File too large. Max ${MAX_BYTES / 1024 / 1024} MB` });
  }

  console.error(err);
  return res.status(500).json({ error: 'Unexpected server error' });
});

/**
 * Deleting photos when their time is up. Each one is deleted on a timer set
 * when it is taken (`deleteWhenDue`); this sweep is the safety net, for
 * photos whose timer never fired — the booth was closed, or restarted, while
 * they came due — and for any taken under a longer lifetime than Settings now
 * says. A photo goes when its own expiry passes, or when it is older than the
 * lifetime as set now, whichever comes first. Photos a guest let us keep are
 * never due (see `dueBy`).
 */
function sweepPhotos() {
  const now = new Date();
  const takenBefore = new Date(now.getTime() - photoMinutes() * 60 * 1000).toISOString();
  const tokens = store.photos.dueBy(now.toISOString(), takenBefore);
  if (!tokens.length) return;

  // One photo at a time, each guarded: a single unreadable file must not
  // abandon the rest of the run, or one bad photo keeps every older one alive.
  let swept = 0;
  for (const token of tokens) {
    try {
      deletePhoto(token);
      swept += 1;
    } catch (err) {
      console.error(`  Photo sweep could not delete ${token}: ${err.message}`);
    }
  }
  store.compact();
  console.log(`  Deleted ${swept} of ${tokens.length} photo(s) past their lifetime`);
}

/** Delete this photo when its time is up, if the booth is still running then. */
function deleteWhenDue(token, expiresAt) {
  const ms = Math.max(0, new Date(expiresAt).getTime() - Date.now());
  setTimeout(() => {
    try {
      const photo = store.photos.get(token);
      if (!photo) return; // deleted by hand already
      // Kept by the guest. Unticked later, past this moment, it is deleted
      // by the keep route itself, so nothing needs to come back for it.
      if (photo.keptAt) return;
      deletePhoto(token);
      store.compact();
    } catch (err) {
      console.error(`  Could not delete ${token} on time: ${err.message}`);
    }
  }, ms).unref();
}

const runSweep = () => {
  try {
    sweepPhotos();
  } catch (err) {
    console.error(`  Photo sweep failed: ${err.message}`);
  }
};

/**
 * Once on the way up, then every minute. Starting up catches whatever came
 * due while the booth was closed; the minute is the slack on a timer that, for
 * whatever reason, did not fire. The short delay just keeps the first run off
 * the moment an operator is opening the app and waiting for a camera.
 */
const SWEEP_EVERY_MS = 60 * 1000;
const SWEEP_ON_START_MS = 5 * 1000;
setTimeout(runSweep, SWEEP_ON_START_MS).unref();
setInterval(runSweep, SWEEP_EVERY_MS).unref();

const banner = (label, value) => console.log(`  ${label.padEnd(20)} ${value}`);

/**
 * Start the tunnel, retrying a couple of times before giving up.
 *
 * cloudflared's quick tunnels fail transiently often enough to matter now that
 * the booth has no other way to be reached — a single unlucky attempt at the
 * start of an event would otherwise leave every QR code pointing at a LAN
 * address no guest can reach.
 */
const TUNNEL_ATTEMPTS = 3;

async function openTunnelWithRetries(targetPort) {
  let last = null;
  for (let attempt = 1; attempt <= TUNNEL_ATTEMPTS; attempt++) {
    last = await startTunnel(targetPort);
    if (last.url) return last;
    if (attempt < TUNNEL_ATTEMPTS) {
      console.warn(`  Attempt ${attempt} failed (${last.error}); retrying…`);
      await new Promise(r => setTimeout(r, 2000));
    }
  }
  return last;
}

const server = app.listen(port, '0.0.0.0', async () => {
  console.log('\n  Open House Photo Booth\n');
  banner('Local', `http://localhost:${SERVES_FRONTEND ? port : frontendPort}`);
  banner('Database', store.file);
  banner('Photos stored', `${store.photos.count()} (${store.photos.kept().length} kept by their guests)`);
  banner('Photo folder', PHOTOS_DIR);
  banner('Photo lifetime', `deleted ${photoMinutes()} minute(s) after the QR code unless the guest keeps it, set in Settings`);
  banner('Photo wall', `http://localhost:${SERVES_FRONTEND ? port : frontendPort}/wall`);
  banner('Frontend', SERVES_FRONTEND ? 'served from ./dist' : 'dev server (Vite)');
  banner('Typed pictures', IN_CHECKOUT ? 'cache/, pushed to GitHub as they are made' : `${DATA_DIR} (backgrounds, avatars)`);
  // Anything kept but not pushed last time, say with no network, goes up now.
  cacheSync?.flush();

  // The booth runs on a laptop now, with nothing hosting it. The tunnel is
  // the only way a guest's phone reaches it, so it always starts — there is
  // no "skip the tunnel" mode, because a booth without one cannot hand out a
  // single photo.
  if (fixedPublicUrl()) {
    banner('Public URL', `${getPublicOrigin()}  (PUBLIC_URL)`);
  } else {
    if (process.env.PUBLIC_URL) {
      console.warn(`\n  PUBLIC_URL is ${process.env.PUBLIC_URL}, which only this laptop can open;`);
      console.warn('  ignoring it so the QR codes work. Clear it on the Environment tab.');
    }
    console.log('\n  Opening a public tunnel…');
    const { url, error } = await openTunnelWithRetries(SERVES_FRONTEND ? port : frontendPort);
    if (url) {
      tunnelOrigin = url;
      console.log('');
      banner('Public URL', url);
    } else {
      console.log('');
      console.error(`  No public tunnel (${error}).`);
      console.error('  QR codes will only work for phones on this same network.');
      console.error(`  Fell back to ${getPublicOrigin()}`);
    }
  }
  console.log('');
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`\n  Port ${port} is already in use — is the booth already running?\n`);
  } else {
    console.error(err);
  }
  process.exitCode = 1;
});
