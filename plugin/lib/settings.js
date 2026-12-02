/**
 * Settings — user settings owned by the webapp, stored as settings.json in the
 * plugin's data directory.
 *
 * Kept apart from SignalK's plugin config on purpose: the admin Plugin Config
 * form and the webapp would otherwise both write the same object and could
 * overwrite each other, and changes here apply live (Sync reads them every
 * tick) without restarting the plugin mid-trip. The plugin config keeps only
 * the API key and advanced options.
 */
const fs = require('node:fs');
const path = require('node:path');

const VISIBILITIES = ['private', 'following', 'everyone'];

/** Every setting: default value and validation rule. */
const FIELDS = {
  auto:           { type: 'boolean', default: false },
  interval:       { type: 'number', default: 60, min: 10, max: 3600 },  // seconds
  minSpeed:       { type: 'number', default: 1, min: 0, max: 20 },      // knots
  tripStartDelay: { type: 'number', default: 2, min: 0, max: 60 },      // minutes
  tripEndDelay:   { type: 'number', default: 30, min: 1, max: 1440 },   // minutes
  turnBoost:      { type: 'boolean', default: true },
  turnThreshold:  { type: 'number', default: 20, min: 1, max: 180 },    // degrees
  offlineBuffer:  { type: 'boolean', default: true },
  saveTrip:       { type: 'boolean', default: true },
  tripVisibility: { type: 'enum', default: 'everyone', values: VISIBILITIES }
};

// Settings that used to exist. Ignored quietly if still in a stored file.
// tripDetection: Auto now picks navigation.state or speed by itself.
const RETIRED = new Set(['tripDetection']);

function defaults() {
  const out = {};
  for (const [key, rule] of Object.entries(FIELDS)) out[key] = rule.default;
  return out;
}

/** Validate one value against its rule. Returns an error string or null. */
function checkField(key, value) {
  const rule = FIELDS[key];
  if (!rule) return `unknown setting "${key}"`;
  switch (rule.type) {
    case 'boolean':
      return typeof value === 'boolean' ? null : `${key} must be true or false`;
    case 'number':
      if (typeof value !== 'number' || !Number.isFinite(value)) return `${key} must be a number`;
      if (value < rule.min || value > rule.max) return `${key} must be between ${rule.min} and ${rule.max}`;
      return null;
    case 'enum':
      return rule.values.includes(value) ? null : `${key} must be one of ${rule.values.join(', ')}`;
    default:
      return `${key} has no rule`;
  }
}

/**
 * Validate a partial update. Every key must be known and valid; nothing is
 * applied unless all are.
 * @returns {{ ok: true } | { ok: false, errors: string[] }}
 */
function validate(partial) {
  if (!partial || typeof partial !== 'object' || Array.isArray(partial)) {
    return { ok: false, errors: ['settings must be an object'] };
  }
  const errors = Object.entries(partial)
    .map(([key, value]) => checkField(key, value))
    .filter(Boolean);
  return errors.length ? { ok: false, errors } : { ok: true };
}

class Settings {
  constructor(app) {
    this.app = app;
    this.filePath = path.join(app.getDataDirPath(), 'settings.json');
    this.values = defaults();
  }

  /**
   * Load from disk. A missing file means defaults. An unreadable file or an
   * invalid individual value falls back to the default for that value, logged,
   * so a hand-edited typo never stops the plugin.
   */
  load() {
    let stored;
    try {
      stored = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') {
        this.app.error(`[Settings] could not read ${this.filePath} (${error.message}) — using defaults`);
      }
      this.values = defaults();
      return this.values;
    }

    const values = defaults();
    for (const [key, value] of Object.entries(stored || {})) {
      if (RETIRED.has(key)) continue;
      const problem = checkField(key, value);
      if (problem) {
        this.app.error(`[Settings] ignoring stored value: ${problem}`);
        continue;
      }
      values[key] = value;
    }
    this.values = values;
    return this.values;
  }

  /** Current settings (a copy). */
  get() {
    return { ...this.values };
  }

  /**
   * Validate and apply a partial update, then persist. All-or-nothing.
   * @returns {{ ok: true, settings: object } | { ok: false, errors: string[] }}
   */
  update(partial) {
    const result = validate(partial);
    if (!result.ok) return result;

    const next = { ...this.values, ...partial };
    try {
      // Write-then-rename so a crash mid-write cannot leave a truncated file.
      const tmp = `${this.filePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(next, null, 2));
      fs.renameSync(tmp, this.filePath);
    } catch (error) {
      this.app.error(`[Settings] could not save: ${error.message}`);
      return { ok: false, errors: [`could not save settings: ${error.message}`] };
    }
    this.values = next;
    return { ok: true, settings: this.get() };
  }
}

module.exports = Settings;
module.exports.FIELDS = FIELDS;
module.exports.VISIBILITIES = VISIBILITIES;
module.exports.defaults = defaults;
module.exports.validate = validate;
