/**
 * One-time Google Drive setup for the nightly backup. Run on your own computer, in the server folder:
 *   npm run setup:drive
 * It asks for the OAuth Client ID and Client Secret (from Google Cloud, client type "Desktop app"),
 * opens Google's sign-in page, and when you allow access it prints the values to paste into Render.
 * Nothing is saved or sent anywhere else.
 */
import http from 'http';
import crypto from 'crypto';
import readline from 'readline';
import { exec } from 'child_process';

const SCOPE = 'https://www.googleapis.com/auth/drive.file';

// Reads line by line, so pasting both values at once also works.
const rl = readline.createInterface({ input: process.stdin, terminal: false });
const lines = rl[Symbol.asyncIterator]();
const ask = async (question) => {
  process.stdout.write(question);
  const { value } = await lines.next();
  return String(value || '').trim();
};
console.log('\nFIVEM backup – Google Drive setup\n');
const clientId = await ask('Paste the Client ID: ');
const clientSecret = await ask('Paste the Client Secret: ');
rl.close();
if (!clientId.endsWith('.apps.googleusercontent.com') || !clientSecret) {
  console.error('\nThat does not look like a Google OAuth Client ID and Secret. Copy them again from Google Cloud > Credentials.');
  process.exit(1);
}

const state = crypto.randomBytes(16).toString('hex');
const server = http.createServer();
await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
const redirect = `http://127.0.0.1:${server.address().port}`;

const url = `https://accounts.google.com/o/oauth2/v2/auth?${new URLSearchParams({
  client_id: clientId,
  redirect_uri: redirect,
  response_type: 'code',
  scope: SCOPE,
  access_type: 'offline',
  prompt: 'consent',
  state,
})}`;

console.log('\nOpening Google in your browser. Sign in with the COMPANY Google account and press Allow.');
console.log('If the browser does not open, copy this link into it:\n');
console.log(url, '\n');
if (process.platform === 'win32') exec(`start "" "${url}"`);
else exec(`${process.platform === 'darwin' ? 'open' : 'xdg-open'} "${url}"`);

const code = await new Promise((resolve, reject) => {
  server.on('request', (req, res) => {
    const u = new URL(req.url, redirect);
    if (u.pathname !== '/') return res.writeHead(404).end();
    const fail = (msg) => {
      res.writeHead(400, { 'Content-Type': 'text/plain' }).end(`${msg}\nYou can close this tab.`);
      reject(new Error(msg));
    };
    if (u.searchParams.get('state') !== state) return fail('This answer did not come from the sign-in this setup started.');
    if (u.searchParams.get('error')) return fail(`Google said: ${u.searchParams.get('error')}`);
    res.writeHead(200, { 'Content-Type': 'text/plain' }).end('Done. Go back to the command window. You can close this tab.');
    resolve(u.searchParams.get('code'));
  });
}).finally(() => server.close());

const res = await fetch('https://oauth2.googleapis.com/token', {
  method: 'POST',
  headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams({ code, client_id: clientId, client_secret: clientSecret, redirect_uri: redirect, grant_type: 'authorization_code' }),
});
const j = await res.json();
if (!res.ok || !j.refresh_token) {
  console.error(`\nGoogle did not give a lasting key (${j.error || res.status}). Run this again; make sure you press Allow.`);
  process.exit(1);
}

const backupKey = crypto.randomBytes(32).toString('base64url');
console.log('\nSuccess. Add these 4 lines on Render (backend service > Environment), then Save:\n');
console.log(`GOOGLE_CLIENT_ID=${clientId}`);
console.log(`GOOGLE_CLIENT_SECRET=${clientSecret}`);
console.log(`GOOGLE_REFRESH_TOKEN=${j.refresh_token}`);
console.log(`BACKUP_KEY=${backupKey}`);
console.log('\nAlso put the same BACKUP_KEY in GitHub (backend repo > Settings > Secrets and variables > Actions).');
console.log('Keep these private: do not paste them into chat, email or any file in the repo.\n');
