/**
 * Contract naming rule
 * ---------------------------------------------------------------------------
 * Every client contract is named to one exact format, used for BOTH the file
 * and the SignWell document, because the Slack automation matches on the
 * prefix:
 *
 *   MSB Client Contract - [Client Legal Name] [MM.DD.YYYY]
 *   VVCS Client Contract - [Client Legal Name] [MM.DD.YYYY]
 *
 * Rules (set by Vince, 2026-10-15):
 *   - MSB / Midwest Service Bureau            -> "MSB"
 *   - Vegas Valley / Vegas V / VV / VVCS      -> "VVCS"
 *   - Company unclear                         -> ask before generating
 *   - Client legal name exactly as written, LLC / Inc kept, real spaces
 *   - Date the contract is generated, US Central, MM.DD.YYYY with dots
 *   - Nothing else: no timestamps, ids, FINAL / rev / v2
 *   - Strip  / \ : * ? " < > |  from client names
 *   - A revision resent later just uses the new date
 */

// Characters that are illegal in filenames and must never reach a name.
const ILLEGAL = /[\/\\:*?"<>|]/g;

/** 'MSB' or 'VVCS' from a company config object, or null if undecidable. */
function companyCode(company) {
  const id = company && typeof company === 'object' ? company.id : String(company || '').toLowerCase();
  if (id === 'vegasvalley') return 'VVCS';
  if (id === 'msb') return 'MSB';
  const s = String(id || '').toLowerCase();
  if (/^(vv|vvcs|vegas)/.test(s)) return 'VVCS';
  if (/^(msb|midwest)/.test(s)) return 'MSB';
  return null;
}

/** MM.DD.YYYY in US Central - the date the contract is generated. */
function chicagoDateDots(d = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/Chicago',
    month: '2-digit',
    day: '2-digit',
    year: 'numeric'
  }).formatToParts(d).reduce((a, p) => (a[p.type] = p.value, a), {});
  return `${parts.month}.${parts.day}.${parts.year}`;
}

/**
 * Clean a client name for use in a filename without rewriting it:
 * drop illegal characters, collapse whitespace, trim. Everything else -
 * including LLC, Inc, commas, ampersands and DBA - is kept as written.
 */
function sanitizeClientName(name) {
  return String(name || '')
    .replace(ILLEGAL, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * The canonical contract name, with no file extension.
 * e.g. "MSB Client Contract - Keycentrix LLC 10.15.2026"
 */
function buildContractName({ company, clientName, date }) {
  const code = companyCode(company);
  if (!code) throw new Error('Cannot name a contract without knowing the company (MSB or VVCS)');
  const client = sanitizeClientName(clientName);
  if (!client) throw new Error('Cannot name a contract without a client name');
  return `${code} Client Contract - ${client} ${chicagoDateDots(date)}`;
}

/** Same name with the .docx extension, for the actual file. */
function contractFileName(opts) {
  return `${buildContractName(opts)}.docx`;
}

// ---------------------------------------------------------------------------
// Ambiguity check
// ---------------------------------------------------------------------------

const MSB_TOKEN = /\b(msb|midwest(\s+service\s+bureau)?)\b/i;
const VV_TOKEN = /\b(vvcs|vv|vegas\s*v(alley)?|vegas)\b/i;

/**
 * Is the requested company genuinely unclear?
 *
 * True when the request names both companies ("Company: MSB or Vegas V" -
 * something Avery has actually sent) or names neither. Both cases used to
 * resolve silently: a request mentioning both matched Vegas Valley because
 * its keywords were tested first, and a request mentioning neither fell
 * through to MSB. Either way a contract could go out under the wrong entity,
 * with the wrong NMLS ID and the wrong governing law, so now we ask.
 *
 * @param {String} text the full request text
 * @returns {{ambiguous:Boolean, reason:String|null}}
 */
function companyAmbiguity(text) {
  const t = String(text || '');

  // Prefer an explicit "Company:" line when there is one.
  const line = (t.match(/^\s*company\s*:\s*(.+)$/im) || [])[1];
  const scope = line !== undefined ? line : t;

  const msb = MSB_TOKEN.test(scope);
  const vv = VV_TOKEN.test(scope);

  if (msb && vv) return { ambiguous: true, reason: 'both' };
  if (!msb && !vv) return { ambiguous: true, reason: 'neither' };
  return { ambiguous: false, reason: null };
}

module.exports = {
  buildContractName,
  contractFileName,
  companyCode,
  companyAmbiguity,
  // exported for tests
  _internals: { chicagoDateDots, sanitizeClientName }
};
