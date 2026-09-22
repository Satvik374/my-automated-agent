/**
 * One-time helper: mint a Google refresh token for sending mail via the Gmail
 * API (HTTPS). Use this when SMTP ports are blocked, e.g. Render's free plan.
 *
 *   1. https://console.cloud.google.com/ -> new project
 *   2. APIs & Services -> Library -> enable "Gmail API"
 *   3. APIs & Services -> OAuth consent screen -> External -> add yourself as a
 *      test user (the gmail.send scope is not sensitive, so no review is needed)
 *   4. Credentials -> Create credentials -> OAuth client ID -> Desktop app
 *   5. Copy the client ID + secret into .env, then run:
 *
 *        node scripts/gmail-oauth.js
 *
 * The script opens a local callback on http://localhost:<port> and prints the
 * values to paste into .env. Add --test you@example.com to also send a real
 * test message through the same code path the agent uses.
 */
import http from 'node:http';
import { createRequire } from 'node:module';
import { randomBytes } from 'node:crypto';

const require = createRequire(import.meta.url);
const dotenv = require('dotenv');
dotenv.config({ quiet: true });

const SCOPE = 'https://www.googleapis.com/auth/gmail.send';
const argv = process.argv.slice(2);
const testIndex = argv.indexOf('--test');
const testRecipient = testIndex >= 0 ? argv[testIndex + 1] : null;
const portIndex = argv.indexOf('--port');
const port = portIndex >= 0 ? Number(argv[portIndex + 1]) : 53682;

const clientId = process.env.GOOGLE_CLIENT_ID?.trim();
const clientSecret = process.env.GOOGLE_CLIENT_SECRET?.trim();

if (!clientId || !clientSecret) {
  console.error(
    'Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in .env first (Credentials -> OAuth client ID -> Desktop app).',
  );
  process.exit(1);
}

const redirectUri = `http://localhost:${port}`;
const state = randomBytes(12).toString('hex');

const authUrl =
  'https://accounts.google.com/o/oauth2/v2/auth?' +
  new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: SCOPE,
    access_type: 'offline',
    prompt: 'consent',
    state,
  });

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${port}`);

  if (url.searchParams.get('error')) {
    res.writeHead(400, { 'content-type': 'text/plain' });
    res.end(`Google returned an error: ${url.searchParams.get('error')}`);
    console.error(`Authorization failed: ${url.searchParams.get('error')}`);
    server.close();
    process.exit(1);
    return;
  }

  const code = url.searchParams.get('code');
  if (!code) {
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('Waiting for /?code=... from Google.');
    return;
  }

  if (url.searchParams.get('state') !== state) {
    res.writeHead(400, { 'content-type': 'text/plain' });
    res.end('State mismatch - start over.');
    server.close();
    process.exit(1);
    return;
  }

  try {
    const tokenResponse = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        code,
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: redirectUri,
        grant_type: 'authorization_code',
      }),
    });
    const tokens = await tokenResponse.json();

    if (!tokenResponse.ok || !tokens.refresh_token) {
      throw new Error(
        tokens.error_description ?? tokens.error ?? 'no refresh_token returned (revoke access and retry)',
      );
    }

    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Done. You can close this tab and return to the terminal.');

    console.log('\nSuccess. Add these to your .env (and to Render\'s environment):\n');
    console.log(`GOOGLE_CLIENT_ID=${clientId}`);
    console.log(`GOOGLE_CLIENT_SECRET=${clientSecret}`);
    console.log(`GOOGLE_REFRESH_TOKEN=${tokens.refresh_token}`);
    console.log('MAIL_SEND_MODE=gmail-api\n');
    console.log('Keep GMAIL_APP_PASSWORD too - it is what reads your inbox over IMAP.');

    if (testRecipient) {
      const { createMailer } = await import('../src/mailer.js');
      const { loadConfig } = await import('../src/config.js');
      const { createLogger } = await import('../src/logger.js');
      const config = loadConfig({
        ...process.env,
        GOOGLE_CLIENT_ID: clientId,
        GOOGLE_CLIENT_SECRET: clientSecret,
        GOOGLE_REFRESH_TOKEN: tokens.refresh_token,
        MAIL_SEND_MODE: 'gmail-api',
      });
      const mailer = createMailer({ config, logger: createLogger('info') });
      const info = await mailer.send({
        to: testRecipient,
        subject: 'Agent test - Gmail API sending works',
        text: 'This message was sent through the Gmail API over HTTPS. Outgoing mail is working.',
      });
      console.log(`Test message sent to ${testRecipient} (id ${info.messageId})`);
    }

    server.close();
    process.exit(0);
  } catch (error) {
    res.writeHead(500, { 'content-type': 'text/plain' });
    res.end(`Token exchange failed: ${error.message}`);
    console.error(`Token exchange failed: ${error.message}`);
    server.close();
    process.exit(1);
  }
});

server.listen(port, '127.0.0.1', () => {
  console.log('\n1. Open this URL in your browser and approve access for your own Google account:\n');
  console.log(authUrl);
  console.log(`\n2. Waiting for the callback on ${redirectUri} ...`);
  console.log('   (If the browser cannot reach localhost, use the "Desktop app" client type.)\n');
});
