import { AppError } from '../middleware/asyncHandler.js';

/**
 * Google Drive through its plain web API (no Google package needed).
 * Access is the company Google account's own login, given once with `npm run setup:drive`.
 * The "drive.file" permission lets FIVEM see only the files it made itself, never the rest of the Drive.
 */
export const FOLDER_NAME = 'FIVEM ERP Backups';
export const APP_TAG = 'fivem-erp';
const API = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';

export const driveConfigured = () =>
  Boolean(process.env.GOOGLE_CLIENT_ID && process.env.GOOGLE_CLIENT_SECRET && process.env.GOOGLE_REFRESH_TOKEN);

let token = null; // { value, until }
let folderId = null;

async function accessToken() {
  if (!driveConfigured()) throw new AppError('Google Drive is not set up yet. Follow the backup setup guide.', 503);
  if (token && token.until > Date.now() + 60_000) return token.value;
  let res;
  try {
    res = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: process.env.GOOGLE_CLIENT_ID,
        client_secret: process.env.GOOGLE_CLIENT_SECRET,
        refresh_token: process.env.GOOGLE_REFRESH_TOKEN,
        grant_type: 'refresh_token',
      }),
    });
  } catch {
    throw new AppError('Could not reach Google. Try again in a few minutes.', 502);
  }
  const j = await res.json().catch(() => ({}));
  if (!res.ok || !j.access_token) {
    if (j.error === 'invalid_grant' || j.error === 'invalid_client' || j.error === 'unauthorized_client') {
      throw new AppError('Google Drive access was removed or has expired. Run the Google Drive setup step again and update the keys on Render.', 502);
    }
    throw new AppError(`Google refused the login (${j.error || res.status}).`, 502);
  }
  token = { value: j.access_token, until: Date.now() + (Number(j.expires_in) || 3600) * 1000 };
  return token.value;
}

async function call(url, opts = {}, what = 'Google Drive') {
  const headers = { Authorization: `Bearer ${await accessToken()}`, ...(opts.headers || {}) };
  let res;
  try {
    res = await fetch(url, { ...opts, headers });
  } catch {
    throw new AppError(`Could not reach ${what}. Try again in a few minutes.`, 502);
  }
  if (!res.ok) {
    const j = await res.json().catch(() => ({}));
    if (res.status === 404) throw new AppError('That backup file is no longer in Google Drive', 404);
    const reason = j.error?.errors?.[0]?.reason || j.error?.status || res.status;
    if (reason === 'storageQuotaExceeded') throw new AppError('The Google Drive is full. Free some space in Drive, then try again.', 507);
    throw new AppError(`${what} refused the request (${reason}).`, 502);
  }
  return res;
}

const q = (s) => s.replace(/\\/g, '\\\\').replace(/'/g, "\\'");

/** The private backup folder, made the first time it is needed. */
async function folder() {
  if (folderId) return folderId;
  const params = new URLSearchParams({
    q: `name = '${q(FOLDER_NAME)}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`,
    fields: 'files(id)',
    spaces: 'drive',
  });
  const found = await (await call(`${API}/files?${params}`)).json();
  if (found.files?.length) {
    folderId = found.files[0].id;
    return folderId;
  }
  const made = await (
    await call(`${API}/files?fields=id`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: FOLDER_NAME, mimeType: 'application/vnd.google-apps.folder', appProperties: { app: APP_TAG } }),
    })
  ).json();
  folderId = made.id;
  return folderId;
}

/** Uploads a zip into the backup folder. Resumable upload, so any size works. */
export async function uploadBackup(name, bytes, props) {
  const parent = await folder();
  const start = await call(`${UPLOAD}/files?uploadType=resumable&fields=id,name,size,createdTime`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json; charset=UTF-8',
      'X-Upload-Content-Type': 'application/zip',
      'X-Upload-Content-Length': String(bytes.length),
    },
    body: JSON.stringify({ name, parents: [parent], mimeType: 'application/zip', appProperties: { app: APP_TAG, ...props } }),
  });
  const where = start.headers.get('location');
  if (!where) throw new AppError('Google Drive did not accept the upload. Try again.', 502);
  let put;
  try {
    put = await fetch(where, { method: 'PUT', headers: { 'Content-Type': 'application/zip' }, body: bytes });
  } catch {
    throw new AppError('The upload to Google Drive was cut off. Try again.', 502);
  }
  if (!put.ok) throw new AppError(`Google Drive did not save the file (${put.status}).`, 502);
  return put.json();
}

/** Every backup in the folder, newest first. */
export async function listBackups() {
  const parent = await folder();
  const files = [];
  let pageToken = '';
  do {
    const params = new URLSearchParams({
      q: `'${q(parent)}' in parents and trashed = false`,
      fields: 'nextPageToken,files(id,name,size,createdTime,appProperties)',
      orderBy: 'createdTime desc',
      pageSize: '1000',
      spaces: 'drive',
    });
    if (pageToken) params.set('pageToken', pageToken);
    const j = await (await call(`${API}/files?${params}`)).json();
    files.push(...(j.files || []));
    pageToken = j.nextPageToken || '';
  } while (pageToken);
  return files.filter((f) => f.appProperties?.app === APP_TAG);
}

/** Name and bytes of one backup; refuses anything that is not a FIVEM backup in the folder. */
export async function downloadBackup(id) {
  if (!/^[\w-]{10,200}$/.test(String(id))) throw new AppError('Choose a backup from the list', 400);
  const parent = await folder();
  const meta = await (await call(`${API}/files/${id}?fields=id,name,parents,trashed,appProperties`)).json();
  if (meta.trashed || meta.appProperties?.app !== APP_TAG || !meta.parents?.includes(parent)) {
    throw new AppError('That file is not a FIVEM backup', 404);
  }
  const res = await call(`${API}/files/${id}?alt=media`);
  return { name: meta.name, bytes: new Uint8Array(await res.arrayBuffer()) };
}

/** Moves a file to Drive's trash (Google empties it after 30 days). */
export async function trashBackup(id) {
  await call(`${API}/files/${id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ trashed: true }),
  });
}
