'use strict';
/**
 * store.js - local-first data layer.
 *
 * Leads, messages, and settings live in local JSON files under DATA_DIR.
 * All reads used by the bot and dashboard come from here - instant, no
 * network dependency. The Google Sheet (via sheets.js) is a background
 * mirror only: every write here also queues a best-effort sync to the
 * Sheet, but a slow or unreachable Sheet NEVER blocks a WhatsApp reply
 * or a dashboard page load.
 */

const fs = require('fs');
const path = require('path');
const sheets = require('./sheets');

const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(__dirname, '..', 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

const PATHS = {
  leads: path.join(DATA_DIR, 'leads.json'),
  messages: path.join(DATA_DIR, 'messages.json'),
  settings: path.join(DATA_DIR, 'settings.json'),
};

function readJson(file, fallback) {
  try {
    if (!fs.existsSync(file)) return fallback;
    const raw = fs.readFileSync(file, 'utf8');
    if (!raw.trim()) return fallback;
    return JSON.parse(raw);
  } catch (err) {
    console.error(`[store] could not read ${path.basename(file)}: ${err.message}`);
    return fallback;
  }
}

function writeJson(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file); // atomic-ish, avoids a half-written file on crash
}

/* ---------------- Settings ---------------- */

const DEFAULT_SETTINGS = {
  botEnabled: true,
  followupEnabled: true,
  followupMessage: "Hi {name}, just following up on your enquiry with {business} - would you like to go ahead? Reply STOP if you'd rather we didn't contact you again.",
  followupDelayHours: 24,
  followupMaxAttempts: 3,
  reviewReminderEnabled: true,
  reviewReminderDelayHours: 48,
  reviewReminderMaxAttempts: 2,
  reviewReminderMessage: "Hi {name}, just a quick reminder - we'd really appreciate a Google review when you get a moment: {reviewLink}",
  adminNotificationNumber: '', // WhatsApp number to ping when a new lead completes their enquiry

  // Instagram DM bot. Empty igSystemPrompt means instagram.js falls back to
  // its own built-in prompt, so the bot still works before anyone edits this.
  igBotEnabled: true,
  igSystemPrompt: '',
  // Used to build the "Message on Instagram" link shown to a visitor.
  igUsername: '',
  // Set the first time Meta verifies the callback URL, or an event arrives.
  // Meta only verifies once, so this must survive redeploys.
  igWebhookVerifiedAt: '',

  /* ---- Business profile ----
   * What the bot believes it is working for. Every field here is empty by
   * default, and an empty field falls back to config.business (i.e. the env
   * vars), so an existing deploy keeps behaving exactly as it did before
   * anyone opens this screen. Fill them in from the dashboard to point the
   * same deploy at a different business - a clinic, a shop, anything - with
   * no redeploy and no code change.
   */
  bizName: '',
  // One line finishing "You are the assistant for X, ...".
  bizWhat: '',
  // One service or treatment per line.
  bizServices: '',
  // Comma-separated towns/areas covered. Empty means don't mention area.
  bizAreas: '',
  bizAddress: '',
  bizPhone: '',
  // What the bot should find out, one point per line.
  bizCollect: '',
  // The action to steer towards once it knows enough.
  bizOffer: '',
  // Hard limits, one per line. These become "never do this" instructions.
  bizRules: '',
  // The price list, one line per item. Filled in, the bot may answer "how
  // much?" with a range from this list and nothing else. Left empty, it is
  // told to quote nothing at all, which is the safer default.
  bizPrices: '',
  // How to open a conversation, and how to close one. Both optional.
  bizGreeting: '',
  bizWrapUp: '',
  // Labels for the four flexible lead fields, in order. Comma-separated.
  // Stored in the lead as carpetType/room/size/colour for sheet
  // compatibility, but shown and asked about under these names.
  bizFieldLabels: '',
  // Whether the bot needs the customer's home address and postcode. True for
  // anyone who travels to the customer (a fitter, a measure visit); false for
  // anyone the customer comes to (a clinic, a salon), who only needs a phone
  // number. Left true so existing deploys keep asking exactly as before.
  bizNeedsAddress: true,
};

let settingsCache = null;

function getSettings() {
  if (!settingsCache) settingsCache = { ...DEFAULT_SETTINGS, ...readJson(PATHS.settings, {}) };
  return settingsCache;
}

function updateSettings(patch) {
  settingsCache = { ...getSettings(), ...patch };
  writeJson(PATHS.settings, settingsCache);
  sheets.syncSettings(settingsCache); // fire-and-forget background mirror
  return settingsCache;
}

/**
 * Same as updateSettings, but waits for the Sheet mirror to actually
 * complete before returning. Settings changes are rare (dashboard/admin
 * action, not a hot chat-reply path) so a couple of seconds' wait here is
 * fine - and it means a redeploy right after saving won't restore a stale
 * value from the Sheet on the next restart. Use this from the dashboard's
 * "save settings" route; use plain updateSettings anywhere on a path that
 * must stay instant.
 */
async function updateSettingsAwaitSync(patch) {
  settingsCache = { ...getSettings(), ...patch };
  writeJson(PATHS.settings, settingsCache);
  await sheets.syncSettingsAwait(settingsCache);
  return settingsCache;
}

/* ---------------- Leads ---------------- */

let leadsCache = null;

function newLead(phone) {
  return {
    phone,
    name: '',
    status: 'new',
    carpetType: '',
    room: '',
    size: '',
    colour: '',
    budget: '',
    preferredTime: '',
    customerAddress: '',
    postcode: '',
    contactNumber: '',
    source: 'whatsapp',
    createdAt: new Date().toISOString(),
    lastContacted: '',
    followupCount: 0,
    reviewSent: false,
    humanTakeover: false,
    interestedNotified: false,
    bookedNotified: false,
    priceCallbackNotified: false,
    // When this conversation was last opened in the dashboard. Instagram's
    // own read state cannot be set through the providers we use, so the
    // dashboard keeps its own - that is what tells you what you have
    // actually looked at.
    dashboardSeenAt: '',
    // Zernio addresses a reply by conversation rather than by person.
    conversationId: '',
  };
}

/*
 * The Sheet stores everything as text, so a restored lead comes back with
 * "TRUE"/"3" instead of true/3. These flags are anti-spam gates - a string
 * "TRUE" fails `=== true` and the customer would get the review request or
 * admin alert all over again - so convert them back on restore.
 */
const BOOLEAN_FIELDS = ['reviewSent', 'humanTakeover', 'interestedNotified', 'bookedNotified', 'priceCallbackNotified'];
const NUMBER_FIELDS = ['followupCount', 'reviewReminderCount'];
const DATE_FIELDS = ['createdAt', 'lastContacted', 'reviewRequestedAt', 'dashboardSeenAt'];

function toBool(value) {
  return value === true || String(value).trim().toLowerCase() === 'true';
}

function normalizeLead(raw) {
  const lead = { ...newLead(String(raw.phone)), ...raw, phone: String(raw.phone) };
  for (const f of BOOLEAN_FIELDS) lead[f] = toBool(lead[f]);
  for (const f of NUMBER_FIELDS) lead[f] = Number(lead[f]) || 0;
  for (const f of DATE_FIELDS) {
    if (lead[f] && Number.isNaN(new Date(lead[f]).getTime())) lead[f] = '';
  }
  for (const [k, v] of Object.entries(lead)) {
    if (v === null || v === undefined) lead[k] = '';
  }
  // A Google Sheet cell cannot hold a real null - it comes back as the text
  // "null", which is a non-empty string, so every "is this filled in?" check
  // passes and the dashboard prints the word null where a name should be.
  // Caught here so one round-trip through the Sheet cannot poison a lead.
  for (const [k, v] of Object.entries(lead)) {
    if (typeof v === 'string' && isNullish(v)) lead[k] = '';
  }
  return lead;
}

/** Text that means "no value" rather than being one. */
function isNullish(value) {
  const v = String(value).trim().toLowerCase();
  return v === '' || v === 'null' || v === 'undefined' || v === 'nan' || v === 'none';
}

/**
 * Strip no-value fields before they are stored.
 *
 * The model returns null for anything the customer has not mentioned, and
 * those nulls used to be written straight through to the Sheet, which turned
 * them into the text "null" on the way back. Dropping them here means an
 * absent field stays absent instead of overwriting something already known.
 */
function cleanFields(fields) {
  const out = {};
  for (const [k, v] of Object.entries(fields || {})) {
    if (v === null || v === undefined) continue;
    if (typeof v === 'string' && isNullish(v)) continue;
    out[k] = v;
  }
  return out;
}

function loadLeads() {
  if (!leadsCache) {
    // { [phone]: leadObject }. Normalised on the way in, once, so leads saved
    // before the "null" text was being stripped are cleaned up on first read
    // rather than sitting there showing the word null until something edits
    // them. Nothing is written back here - the next save persists it.
    const raw = readJson(PATHS.leads, {});
    leadsCache = {};
    for (const [phone, lead] of Object.entries(raw)) {
      if (!lead) continue;
      leadsCache[phone] = normalizeLead({ ...lead, phone });
    }
  }
  return leadsCache;
}

function saveLeads() {
  writeJson(PATHS.leads, leadsCache);
}

function getLead(phone) {
  return loadLeads()[phone] || null;
}

function upsertLead(phone, fields) {
  const leads = loadLeads();
  const existing = leads[phone] || newLead(phone);
  const updated = { ...existing, ...cleanFields(fields) };
  leads[phone] = updated;
  saveLeads();
  sheets.syncLead(updated); // fire-and-forget background mirror
  return updated;
}

/**
 * Same as upsertLead, but waits for the Sheet mirror to complete before
 * returning. Use this ONLY for the anti-spam gate flags (reviewSent,
 * priceCallbackNotified, followupCount, reviewReminderCount, etc.) - if a
 * restart's Sheet-restore rolled one of these back to a stale value, the
 * customer would get a duplicate message. Not for routine chat-field
 * updates (name, carpetType, etc.) - those stay on the fast fire-and-forget
 * path so a WhatsApp reply is never delayed by the Sheet.
 */
async function upsertLeadAwaitSync(phone, fields) {
  const leads = loadLeads();
  const existing = leads[phone] || newLead(phone);
  const updated = { ...existing, ...cleanFields(fields) };
  leads[phone] = updated;
  saveLeads();
  await sheets.syncLeadAwait(updated);
  return updated;
}

function getAllLeads() {
  return Object.values(loadLeads()).sort(
    (a, b) => new Date(b.createdAt || 0) - new Date(a.createdAt || 0)
  );
}

function getLeadsNeedingFollowup() {
  const { followupDelayHours, followupMaxAttempts } = getSettings();
  const cutoffMs = followupDelayHours * 60 * 60 * 1000;
  const now = Date.now();
  return getAllLeads().filter((lead) => {
    if (lead.status !== 'interested') return false;
    if ((lead.followupCount || 0) >= followupMaxAttempts) return false;
    const last = lead.lastContacted ? new Date(lead.lastContacted).getTime() : 0;
    return now - last >= cutoffMs;
  });
}

function getLeadsAwaitingReview() {
  return getAllLeads().filter((lead) => lead.status === 'completed' && lead.reviewSent !== true);
}

/** Leads already asked for a review, but no reminder sent yet (or due for another one). */
function getLeadsNeedingReviewReminder() {
  const { reviewReminderDelayHours, reviewReminderMaxAttempts } = getSettings();
  const cutoffMs = reviewReminderDelayHours * 60 * 60 * 1000;
  const now = Date.now();
  return getAllLeads().filter((lead) => {
    if (!lead.reviewSent) return false;
    if ((lead.reviewReminderCount || 0) >= reviewReminderMaxAttempts) return false;
    const last = lead.reviewRequestedAt ? new Date(lead.reviewRequestedAt).getTime() : 0;
    return now - last >= cutoffMs;
  });
}

function setTakeover(phone, humanTakeover) {
  return upsertLead(phone, { humanTakeover: Boolean(humanTakeover) });
}

/** Permanently removes a lead and its full chat history, locally and from the Sheet backup. */
function deleteLead(phone) {
  const leads = loadLeads();
  delete leads[phone];
  saveLeads();

  const messages = loadMessages();
  delete messages[phone];
  saveMessages();

  sheets.syncDeleteLead(phone); // fire-and-forget background mirror
}

/* ---------------- Messages (chat transcripts) ---------------- */

let messagesCache = null;

function loadMessages() {
  if (!messagesCache) messagesCache = readJson(PATHS.messages, {}); // { [phone]: [{role,text,timestamp}] }
  return messagesCache;
}

function saveMessages() {
  writeJson(PATHS.messages, messagesCache);
}

function logMessage(phone, role, text) {
  const messages = loadMessages();
  if (!messages[phone]) messages[phone] = [];
  const entry = { role, text, timestamp: new Date().toISOString() };
  messages[phone].push(entry);
  // Cap history per lead so the file doesn't grow unbounded on a long-running bot
  if (messages[phone].length > 500) messages[phone] = messages[phone].slice(-500);
  saveMessages();
  sheets.syncMessage(phone, entry); // fire-and-forget background mirror
  return entry;
}

function getMessages(phone) {
  return loadMessages()[phone] || [];
}

/**
 * Works out what a conversation needs from the person running it.
 *
 * Instagram's read state cannot be set through either provider, so the badge
 * on the phone stays lit whatever the bot does. This is the replacement: the
 * dashboard decides for itself what is handled and what is waiting, which is
 * more use anyway - an unread badge cannot tell you the bot already answered.
 *
 * Returns, for one thread:
 *   attention  - why it needs a person: takeover | unanswered | callback | null
 *   unseen     - someone wrote since this thread was last opened here
 *   answered   - the newest incoming message has a reply after it
 */
function threadState(lead, thread) {
  const inbound = [...thread].reverse().find((m) => m.role === 'user');
  const lastInboundAt = inbound ? inbound.timestamp : null;

  const reply = [...thread].reverse().find((m) => m.role === 'assistant' || m.role === 'human');
  const lastReplyAt = reply ? reply.timestamp : null;

  const answered = Boolean(
    lastInboundAt && lastReplyAt && new Date(lastReplyAt) >= new Date(lastInboundAt)
  );

  let attention = null;
  if (lead.humanTakeover === true) attention = 'takeover';
  else if (lead.priceCallbackNotified === true) attention = 'callback';
  else if (lastInboundAt && !answered) attention = 'unanswered';

  const seenAt = lead.dashboardSeenAt ? new Date(lead.dashboardSeenAt) : null;
  const unseen = Boolean(lastInboundAt && (!seenAt || new Date(lastInboundAt) > seenAt));

  return { attention, unseen, answered, lastInboundAt, lastReplyAt };
}

/** Leads plus their last message - powers the dashboard chat list. */
function getChats() {
  const messages = loadMessages();
  return getAllLeads().map((lead) => {
    const thread = messages[lead.phone] || [];
    const last = thread[thread.length - 1];
    return {
      ...lead,
      lastMessage: last?.text || '',
      lastMessageAt: last?.timestamp || lead.lastContacted,
      ...threadState(lead, thread),
    };
  });
}

/** Called when a conversation is opened in the dashboard. */
function markThreadSeen(phone) {
  return upsertLead(phone, { dashboardSeenAt: new Date().toISOString() });
}

/* ---------------- Restore from Sheet on startup ----------------
 * Render's free-tier disk is wiped on every redeploy/restart, same as
 * AUTH_DIR would be without a persistent disk. If the local leads file is
 * empty (fresh disk), pull everything back from the Google Sheet backup
 * before the bot/dashboard start serving - mirrors the WhatsApp session
 * restore pattern in whatsapp.js. Non-fatal if it fails: the app just
 * starts empty and rebuilds locally, same as before this existed.
 */
async function restoreFromSheetIfNeeded() {
  const hasLocalLeads = Object.keys(readJson(PATHS.leads, {})).length > 0;
  if (hasLocalLeads) return { restored: false, reason: 'local data already present' };

  console.log('[store] No local leads found - attempting to restore from Google Sheet backup...');
  let lastError = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const [sheetLeads, sheetMessages, sheetSettings] = await Promise.all([
        sheets.loadAllLeadsFromSheet(),
        sheets.loadAllMessagesFromSheet(),
        sheets.loadSettingsFromSheet(),
      ]);

      if (Array.isArray(sheetLeads) && sheetLeads.length) {
        leadsCache = {};
        for (const lead of sheetLeads) {
          if (!lead || !lead.phone) continue;
          leadsCache[String(lead.phone)] = normalizeLead(lead);
        }
        saveLeads();
        console.log(`[store] Restored ${Object.keys(leadsCache).length} lead(s) from Sheet.`);
      }

      if (Array.isArray(sheetMessages) && sheetMessages.length) {
        messagesCache = {};
        for (const msg of sheetMessages) {
          if (!msg || !msg.phone) continue;
          const phone = String(msg.phone);
          if (!messagesCache[phone]) messagesCache[phone] = [];
          messagesCache[phone].push({ role: msg.role, text: msg.text, timestamp: msg.timestamp });
        }
        for (const phone of Object.keys(messagesCache)) {
          if (messagesCache[phone].length > 500) messagesCache[phone] = messagesCache[phone].slice(-500);
        }
        saveMessages();
        console.log(`[store] Restored messages for ${Object.keys(messagesCache).length} lead(s) from Sheet.`);
      }

      if (sheetSettings && typeof sheetSettings === 'object') {
        settingsCache = { ...DEFAULT_SETTINGS, ...sheetSettings };
        writeJson(PATHS.settings, settingsCache);
        console.log('[store] Restored settings from Sheet.');
      }

      return { restored: true };
    } catch (err) {
      lastError = err;
      console.error(`[store] Restore from Sheet failed (attempt ${attempt}/3): ${err.message}`);
      if (attempt < 3) await new Promise((r) => setTimeout(r, 5000 * attempt));
    }
  }
  console.error('[store] Restore from Sheet gave up - starting empty, non-fatal.');
  return { restored: false, error: lastError && lastError.message };
}

module.exports = {
  DATA_DIR,
  restoreFromSheetIfNeeded,
  getSettings,
  updateSettings,
  updateSettingsAwaitSync,
  getLead,
  upsertLead,
  upsertLeadAwaitSync,
  getAllLeads,
  getLeadsNeedingFollowup,
  getLeadsAwaitingReview,
  getLeadsNeedingReviewReminder,
  setTakeover,
  deleteLead,
  logMessage,
  getMessages,
  getChats,
  markThreadSeen,
  threadState,
};
