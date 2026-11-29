'use strict';
/**
 * The business the bot thinks it works for.
 *
 * The bot used to be hard-wired to one flooring shop: its trade, its towns,
 * its "free measure visit", even its field names lived inside the prompt. That
 * made the dashboard a demo of exactly one business.
 *
 * Everything that made it that shop now lives in settings, editable from the
 * dashboard. Each field falls back to config.business (the env vars) when it
 * is blank, so a deploy that has never opened the new screen behaves exactly
 * as it did before.
 *
 * The four flexible lead fields keep their original storage keys
 * (carpetType/room/size/colour) so existing Google Sheets and saved leads
 * still line up. Only their labels change.
 */

const fs = require('fs');
const path = require('path');
const config = require('./config');
const store = require('./store');

/** Where the editable business seeds live. One .json per business. */
const SEED_DIR = path.join(__dirname, '..', 'seed');

/**
 * Turn a seed file into plain settings.
 *
 * Seeds are written with arrays, because a list of services reads better as a
 * list than as one line with \n in it. Settings store those same lists as
 * newline-separated text, so arrays are joined here. Keys starting with "_"
 * are notes to whoever edits the file and never reach the bot.
 */
function seedToSettings(seed) {
  const out = {};
  for (const [key, value] of Object.entries(seed)) {
    if (key.startsWith('_') || key === 'label') continue;
    out[key] = Array.isArray(value) ? value.join('\n') : value;
  }
  return out;
}

/** Every seed in seed/, keyed by filename. Unreadable files are skipped. */
function loadSeeds() {
  const seeds = {};
  let names = [];
  try {
    names = fs.readdirSync(SEED_DIR).filter((f) => f.endsWith('.json'));
  } catch (err) {
    return seeds; // no seed folder is fine - the built-in presets still work
  }
  for (const file of names) {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(SEED_DIR, file), 'utf8'));
      const key = file.replace(/\.json$/, '');
      seeds[key] = { label: raw.label || key, ...seedToSettings(raw) };
    } catch (err) {
      // A seed with a typo in it must not stop the bot booting.
      console.error(`[business] Could not read seed ${file}: ${err.message}`);
    }
  }
  return seeds;
}

/** Storage keys for the four flexible fields, in label order. */
const FIELD_KEYS = ['carpetType', 'room', 'size', 'colour'];

/** Labels used when the profile doesn't set its own. */
const DEFAULT_FIELD_LABELS = ['Type', 'Area', 'Size', 'Preference'];

function lines(value) {
  return String(value || '')
    .split('\n')
    .map((s) => s.replace(/^[-*•]\s*/, '').trim())
    .filter(Boolean);
}

function csv(value) {
  return String(value || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Ready-made profiles. The dashboard offers these as a starting point; once
 * applied they are ordinary settings the owner can edit freely.
 */
const PRESETS = {
  clinic: {
    label: 'Beauty / cosmetics clinic',
    bizName: 'Alpha Kosmetik',
    bizWhat: 'a beauty and cosmetics clinic',
    bizServices: [
      'Facials and skin treatments',
      'Laser hair removal',
      'Anti-wrinkle and filler treatments',
      'Microneedling and skin needling',
      'Chemical peels',
      'Lash and brow treatments',
      'Body treatments and massage',
      'Skin consultations',
    ].join('\n'),
    bizAreas: '',
    bizCollect: [
      'Their first name',
      'Which treatment they are interested in',
      'Whether they have had this treatment before',
      'Which days and times generally suit them',
    ].join('\n'),
    bizOffer: 'Offer to book them a consultation or an appointment, and ask which days and times generally suit them.',
    bizRules: [
      'Never give medical advice, a diagnosis, or an opinion on whether a treatment is safe for them',
      'Never quote a price for a treatment',
      'Never confirm an appointment as booked - a member of the team confirms it',
      'Never discuss another client or anything said in another conversation',
    ].join('\n'),
    bizFieldLabels: 'Treatment, Area of concern, Sessions, Preference',
    // Clients come to the clinic, so a home address is not needed.
    bizNeedsAddress: false,
  },

  generic: {
    label: 'General business (start blank)',
    bizName: '',
    bizWhat: 'a local business',
    bizServices: '',
    bizAreas: '',
    bizCollect: [
      'Their first name',
      'What they are looking for',
      'When they would like it',
    ].join('\n'),
    bizOffer: 'Offer to have a member of the team get back to them, and ask when suits.',
    bizRules: [
      'Never quote a price yourself',
      'Never confirm anything as booked - a member of the team confirms it',
    ].join('\n'),
    bizFieldLabels: 'Interest, Details, Amount, Preference',
    bizNeedsAddress: false,
  },

  // Anything in seed/ joins the list, so dropping in a .json file is enough
  // to add a business - no code change, and it shows up in the dashboard.
  ...loadSeeds(),
};

/**
 * Put a profile in place at boot when nobody has set one yet.
 *
 * Without this a fresh deploy answers as "the business" with no services and
 * no prices until someone opens Settings - which is exactly when a demo gets
 * shown to someone. Set DEMO_PROFILE to a seed name (e.g. carpet-retailer) to
 * have that one applied. An already-customised profile is never overwritten,
 * so this can never undo a change made from the dashboard.
 *
 * @returns {string|null} the profile applied, or null if nothing was done.
 */
function applyStartupProfile() {
  const wanted = (process.env.DEMO_PROFILE || '').trim();
  if (!wanted) return null;
  if (isCustomised()) return null;

  const preset = PRESETS[wanted];
  if (!preset) {
    console.error(`[business] DEMO_PROFILE="${wanted}" does not match any seed or preset.`);
    return null;
  }

  const settings = { ...preset };
  delete settings.label;
  store.updateSettings(settings);
  return wanted;
}

/**
 * The profile the bot should use right now: settings first, env second.
 * @returns {{
 *   name: string, what: string, services: string[], areas: string[],
 *   address: string, phone: string, website: string,
 *   collect: string[], offer: string, rules: string[],
 *   prices: string[], greeting: string, wrapUp: string,
 *   fieldLabels: string[], fields: {key: string, label: string}[],
 *   needsAddress: boolean
 * }}
 */
function profile() {
  const s = store.getSettings();
  const b = config.business || {};

  /* The env vars describe whatever business this deploy was first set up for.
   * They are the right fallback only while nobody has filled the profile in.
   * Once someone has, an empty box means empty - otherwise a clinic in Zürich
   * inherits the old shop's towns, address and price list, which is worse than
   * saying nothing. So every env fallback is gated on this. */
  const custom = isCustomised();
  const fromEnv = (value) => (custom ? undefined : value);

  const services = lines(s.bizServices);
  const areas = csv(s.bizAreas);

  const labels = csv(s.bizFieldLabels);
  const fieldLabels = FIELD_KEYS.map(
    (_, i) => labels[i] || DEFAULT_FIELD_LABELS[i]
  );

  return {
    name: (s.bizName || fromEnv(b.name) || 'the business').trim(),
    what: (s.bizWhat || '').trim(),
    services: services.length ? services : (fromEnv(b.services) || []),
    areas: areas.length ? areas : (fromEnv(b.serviceAreas) || []),
    address: (s.bizAddress || fromEnv(b.address) || '').trim(),
    phone: (s.bizPhone || fromEnv(b.phone) || '').trim(),
    website: (fromEnv(b.website) || '').trim(),
    collect: lines(s.bizCollect),
    offer: (s.bizOffer || '').trim(),
    rules: lines(s.bizRules),
    // A business with a price list lets the bot answer "how much?" with a
    // range. With none, the bot is told to quote nothing at all.
    prices: lines(s.bizPrices),
    greeting: (s.bizGreeting || '').trim(),
    wrapUp: (s.bizWrapUp || '').trim(),
    fieldLabels,
    fields: FIELD_KEYS.map((key, i) => ({ key, label: fieldLabels[i] })),
    needsAddress: s.bizNeedsAddress !== false,
  };
}

/** True once someone has actually filled the profile in from the dashboard. */
function isCustomised() {
  const s = store.getSettings();
  return Boolean(s.bizName || s.bizWhat || s.bizServices || s.bizCollect);
}

module.exports = {
  profile,
  isCustomised,
  applyStartupProfile,
  PRESETS,
  FIELD_KEYS,
  DEFAULT_FIELD_LABELS,
};
