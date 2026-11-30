const path = require('path');
const crypto = require('crypto');
const express = require('express');
const config = require('./config');
const log = require('./errors');
const {
  startWhatsApp,
  getStatusPayload,
  resetConnection,
  startPairingWithNumber,
  switchToQrMode,
  sendManualMessage,
  saveSessionNow,
  stopWhatsApp,
  reconnectNow,
} = require('./whatsapp');
const { startFollowupScheduler, runFollowups, runReviewRequests, runReviewReminders } = require('./followups');
const sheets = require('./sheets');
const store = require('./store');
const authStore = require('./authStore');
const instagram = require('./instagram');
const business = require('./business');

// Records anything that escaped a try/catch and keeps the process alive - a
// crash here would also drop the live WhatsApp connection.
log.installProcessHandlers();

const COOKIE_NAME = 'ksc_auth';
const AUTH_TOKEN = crypto.createHash('sha256').update(config.dashboard.password).digest('hex');
const COOKIE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

if (!process.env.DASHBOARD_PASSWORD) {
  log.logWarn('startup', 'DASHBOARD_PASSWORD is not set - the dashboard is using the default password. Set it in Render > Environment.');
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function parseCookies(req) {
  const header = req.headers.cookie || '';
  const cookies = {};
  header.split(';').forEach((pair) => {
    const [key, ...rest] = pair.trim().split('=');
    if (key) cookies[key] = decodeURIComponent(rest.join('='));
  });
  return cookies;
}

function requireDashboardAuth(req, res, next) {
  const cookies = parseCookies(req);
  if (safeEqual(cookies[COOKIE_NAME], AUTH_TOKEN)) return next();

  if (req.path.startsWith('/api/')) {
    return res.status(401).json({ error: 'Not logged in' });
  }
  return res.redirect('/login');
}

async function main() {
  log.logInfo('startup', `Starting the bot for ${config.business.name}...`);

  const app = express();
  app.set('trust proxy', 1); // Render terminates HTTPS in front of us
  // Keep the raw body around - Meta signs its webhook payloads and the
  // signature only matches against the exact bytes they sent.
  app.use(express.json({
    verify: (req, res, buf) => { req.rawBody = buf; },
  }));
  app.use(express.urlencoded({ extended: false }));

  app.get('/', (req, res) => res.redirect('/dashboard'));

  // The pitch page. Deliberately public - it is shown to people who have no
  // dashboard login, and it holds nothing private.
  app.get('/presentation', (req, res) => {
    res.sendFile(path.join(__dirname, '..', 'public', 'presentation.html'));
  });

  // Keep this public and cheap - it's what an uptime pinger (UptimeRobot etc.)
  // hits every few minutes to stop Render's free tier spinning the app down.
  app.get('/health', (req, res) => {
    const status = getStatusPayload();
    res.json({
      ok: true,
      // The profile, not the raw env var - otherwise the dashboard header
      // shows whatever this deploy was first set up as instead of the
      // business the bot is actually answering for.
      business: business.profile().name,
      whatsapp: status.whatsapp,
      connected: status.connected,
      time: new Date().toISOString(),
    });
  });

  /* ------------------------- Instagram webhook -------------------------
   * These two MUST stay public and unauthenticated - Meta's servers call
   * them, and they have no dashboard cookie. The POST is protected instead
   * by the app-secret signature check inside instagram.js.
   */

  app.get('/webhook/instagram', (req, res) => instagram.handleVerification(req, res));
  app.post('/webhook/instagram', (req, res) => instagram.handleWebhook(req, res));

  app.get('/login', (req, res) => {
    res.sendFile(path.join(__dirname, '..', 'public', 'login.html'));
  });

  app.post('/login', (req, res) => {
    if (safeEqual(req.body.password, config.dashboard.password)) {
      res.cookie(COOKIE_NAME, AUTH_TOKEN, {
        httpOnly: true,
        sameSite: 'lax',
        secure: req.secure,
        maxAge: COOKIE_MAX_AGE_MS,
      });
      return res.redirect('/dashboard');
    }
    return res.redirect('/login?error=1');
  });

  app.get('/logout', (req, res) => {
    res.clearCookie(COOKIE_NAME);
    res.redirect('/login');
  });

  app.get('/dashboard', requireDashboardAuth, (req, res) => {
    res.sendFile(path.join(__dirname, '..', 'public', 'dashboard.html'));
  });

  /* ------------------------- Leads / chats / settings ------------------------- */

  /**
   * Leads from channels that are switched off are left in place but not
   * listed - otherwise a WhatsApp-only dashboard still shows a table full of
   * "Instagram user 4247" rows from before the channel was hidden. The data
   * is untouched, so turning the channel back on brings them straight back.
   */
  const visibleChannelsOnly = (leads) => (
    config.ui.whatsappOnly
      ? leads.filter((l) => !String(l.phone || '').startsWith('ig:'))
      : leads
  );

  app.get('/api/leads', requireDashboardAuth, (req, res) => {
    res.json(visibleChannelsOnly(store.getAllLeads()));
  });

  app.get('/api/settings', requireDashboardAuth, (req, res) => {
    res.json(store.getSettings());
  });

  // Ready-made business profiles the dashboard offers as a starting point.
  // Applying one just fills the form - nothing is saved until Save is pressed.
  app.get('/api/business/presets', requireDashboardAuth, (req, res) => {
    res.json(business.PRESETS);
  });

  app.post('/api/settings', requireDashboardAuth, async (req, res) => {
    try {
      const updated = await store.updateSettingsAwaitSync(req.body);
      res.json(updated);
    } catch (err) {
      log.logError('dashboard', err, 'Saving settings failed');
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/leads/:phone/status', requireDashboardAuth, (req, res) => {
    res.json(store.upsertLead(req.params.phone, { status: req.body.status }));
  });

  app.delete('/api/leads/:phone', requireDashboardAuth, (req, res) => {
    store.deleteLead(req.params.phone);
    res.json({ ok: true });
  });

  app.get('/api/chats', requireDashboardAuth, (req, res) => {
    res.json(visibleChannelsOnly(store.getChats()));
  });

  // Opening a conversation here counts as having read it. Instagram's own
  // read state cannot be set through either provider, so this is what the
  // "needs you" counts are built on.
  app.get('/api/chats/:phone/messages', requireDashboardAuth, (req, res) => {
    const messages = store.getMessages(req.params.phone);
    if (req.query.markSeen !== 'false') {
      store.markThreadSeen(req.params.phone);
      // Reading it here means it really has been read, so pass that on to
      // Instagram where the provider supports it. Never block the response.
      const lead = store.getLead(req.params.phone);
      if (lead && lead.conversationId) {
        void instagram.markConversationRead(lead.conversationId);
      }
    }
    res.json(messages);
  });

  app.post('/api/chats/:phone/takeover', requireDashboardAuth, (req, res) => {
    res.json(store.setTakeover(req.params.phone, req.body.humanTakeover));
  });

  app.post('/api/chats/:phone/send', requireDashboardAuth, async (req, res) => {
    try {
      // One inbox, two channels: an "ig:" key is an Instagram thread and has
      // to go out through the Graph API, not Baileys.
      if (String(req.params.phone).startsWith('ig:')) {
        await instagram.sendManualMessage(req.params.phone, req.body.text);
      } else {
        await sendManualMessage(req.params.phone, req.body.text);
      }
      res.json({ ok: true });
    } catch (err) {
      log.logError('dashboard', err, `Manual message to ${req.params.phone} failed`);
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/run-now', requireDashboardAuth, async (req, res) => {
    try {
      await runFollowups();
      await runReviewRequests();
      await runReviewReminders();
      res.json({ ok: true });
    } catch (err) {
      log.logError('dashboard', err, 'Manual "run now" failed');
      res.status(500).json({ error: err.message });
    }
  });

  /* ------------------------- WhatsApp connection ------------------------- */

  app.get('/api/status', requireDashboardAuth, (req, res) => {
    res.json({
      ...getStatusPayload(),
      sheetsQueue: sheets.getStatus(),
      errorCounts: log.getCounts(),
      whatsappOnly: config.ui.whatsappOnly,
    });
  });

  // Full relink: clears the session locally and in the Sheet, comes back on QR.
  app.post('/api/whatsapp/relink', requireDashboardAuth, async (req, res) => {
    try {
      await resetConnection();
      res.json({ ok: true });
    } catch (err) {
      log.logError('dashboard', err, 'Relink failed');
      res.status(500).json({ error: err.message });
    }
  });

  // Phone-number pairing code, as an alternative to scanning a QR.
  app.post('/api/whatsapp/pairing-code', requireDashboardAuth, async (req, res) => {
    try {
      const code = await startPairingWithNumber(req.body.number);
      res.json({ ok: true, code });
    } catch (err) {
      log.logError('dashboard', err, 'Requesting a pairing code failed');
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/whatsapp/use-qr', requireDashboardAuth, async (req, res) => {
    try {
      await switchToQrMode();
      res.json({ ok: true });
    } catch (err) {
      log.logError('dashboard', err, 'Switching to QR mode failed');
      res.status(500).json({ error: err.message });
    }
  });

  // "Save login now" - pushes any queued login changes to the Sheet right away.
  app.post('/api/whatsapp/backup-session', requireDashboardAuth, async (req, res) => {
    try {
      const ok = await saveSessionNow();
      res.json({ ok, ...authStore.getInfo() });
    } catch (err) {
      log.logError('dashboard', err, 'Saving the login failed');
      res.status(500).json({ error: err.message });
    }
  });

  app.post('/api/whatsapp/reconnect', requireDashboardAuth, async (req, res) => {
    try {
      await reconnectNow();
      res.json({ ok: true });
    } catch (err) {
      log.logError('dashboard', err, 'Reconnect failed');
      res.status(500).json({ error: err.message });
    }
  });

  // Proves the login actually exists in the Sheet.
  app.get('/api/whatsapp/session-info', requireDashboardAuth, async (req, res) => {
    try {
      res.json(await sheets.authInfo());
    } catch (err) {
      log.logError('dashboard', err, 'Reading session info from the Sheet failed');
      res.status(500).json({ error: err.message });
    }
  });

  /* ------------------------- Instagram (dashboard side) ------------------------- */

  app.get('/api/instagram/status', requireDashboardAuth, async (req, res) => {
    const [live, subscription] = await Promise.all([
      instagram.checkConnection(),
      instagram.checkSubscription(),
    ]);
    res.json({ ...instagram.getStatusPayload(), ...live, subscription });
  });

  // Sends a DM by hand from the dashboard. Only works inside the 24-hour
  // window - the error from Meta is passed straight through so the reason
  // is visible instead of a generic failure.
  app.post('/api/instagram/send', requireDashboardAuth, async (req, res) => {
    try {
      await instagram.sendManualMessage(req.body.to, req.body.text);
      res.json({ ok: true });
    } catch (err) {
      log.logError('instagram', err, 'Manual Instagram message failed');
      res.status(500).json({ error: err.message });
    }
  });

  /* ------------------------- Error log ------------------------- */

  app.get('/api/errors', requireDashboardAuth, (req, res) => {
    const limit = Math.min(Number(req.query.limit) || 100, 300);
    const level = req.query.level || null;
    res.json({ counts: log.getCounts(), entries: log.getEntries(limit, level) });
  });

  app.post('/api/errors/clear', requireDashboardAuth, (req, res) => {
    res.json(log.clear());
  });

  /* ------------------------- Express error handler ------------------------- */

  app.use((err, req, res, next) => {
    log.logError('dashboard', err, `Unhandled error on ${req.method} ${req.path}`);
    if (res.headersSent) return next(err);
    res.status(500).json({ error: err.message });
  });

  // Listen FIRST: loading from the Sheet can take a while (and retries if the
  // Sheet is slow), and Render marks a deploy as failed if nothing answers on
  // the port in time.
  const server = app.listen(config.port, () => {
    log.logInfo('startup', `Server listening on port ${config.port}.`);
  });
  installShutdownHandler(server);

  await store.restoreFromSheetIfNeeded();

  // After the Sheet has loaded, so a profile saved earlier is seen and left
  // alone. Only ever fills a profile that is still empty.
  const seeded = business.applyStartupProfile();
  if (seeded) {
    log.logInfo('startup', `No business profile was set, so the "${seeded}" one was applied. Change it in Settings.`);
  }

  await authStore.load();
  await startWhatsApp();
  startFollowupScheduler();
  startKeepAlive();
}

/**
 * Render's free plan stops a service after about 15 minutes with no requests,
 * and the next visitor waits for a cold start - during which WhatsApp is not
 * connected and the dashboard shows "Reconnecting". A request every few
 * minutes keeps it up. The ping is to our own /health, so it costs nothing and
 * touches no one else.
 *
 * RENDER_EXTERNAL_URL is set by Render itself. Locally there is no such URL
 * and nothing to keep awake, so this does nothing.
 */
function startKeepAlive() {
  const base = (process.env.KEEPALIVE_URL || process.env.RENDER_EXTERNAL_URL || '').replace(/\/+$/, '');
  if (!base) {
    log.logInfo('keepalive', 'No external URL, so the keepalive is off. This is normal when running locally.');
    return;
  }
  if (process.env.KEEPALIVE === 'off') {
    log.logInfo('keepalive', 'Turned off by KEEPALIVE=off.');
    return;
  }

  const everyMs = Math.max(60, Number(process.env.KEEPALIVE_SECONDS || 240)) * 1000;
  const url = `${base}/health`;

  // Counted, not logged line by line: a ping every 4 minutes would bury the
  // Activity log in noise within a day. Only a run of failures is worth saying.
  let consecutiveFailures = 0;

  const timer = setInterval(async () => {
    try {
      const res = await fetch(url, { method: 'GET' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      if (consecutiveFailures >= 3) {
        log.logInfo('keepalive', 'Reaching the service again.');
      }
      consecutiveFailures = 0;
    } catch (err) {
      consecutiveFailures += 1;
      if (consecutiveFailures === 3) {
        log.logWarn('keepalive', `Could not reach ${url} three times running (${err.message}). The service may sleep.`);
      }
    }
  }, everyMs);

  timer.unref?.(); // never hold the process open on shutdown
  log.logInfo('keepalive', `Pinging ${url} every ${Math.round(everyMs / 1000)}s so the service does not sleep.`);
}

/**
 * Render sends SIGTERM on every redeploy/restart and kills the process ~30s
 * later. Use that time to close WhatsApp cleanly (no logout - the login must
 * stay valid for the new deploy) and save everything still queued for the
 * Sheet, instead of exiting straight away and losing it.
 */
function installShutdownHandler(server) {
  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.logWarn('process', `${signal} received - the host is restarting or stopping this service (redeploy or spin-down). Saving and shutting down.`);
    const hardExit = setTimeout(() => process.exit(0), 25000);
    try {
      server.close();
      await stopWhatsApp();
      const drained = await sheets.drain(15000);
      if (!drained) log.logWarn('process', 'Some Sheet updates were still queued at shutdown and may be missing.');
      log.logInfo('process', 'Saved - exiting.');
    } catch (err) {
      log.logError('process', err, 'Error while shutting down');
    } finally {
      clearTimeout(hardExit);
      process.exit(0);
    }
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

main().catch((err) => {
  log.logError('startup', err, 'Fatal startup error');
  process.exit(1);
});
