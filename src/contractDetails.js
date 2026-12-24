/**
 * Reads client name, address, state and rates out of a signed contract PDF.
 * Text comes from poppler's pdftotext (installed in the Dockerfile).
 * Anything not found is left empty: never guess an address or a rate.
 */

const { execFile } = require('child_process');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');

const STATES = { Alabama: 'AL', Alaska: 'AK', Arizona: 'AZ', Arkansas: 'AR', California: 'CA', Colorado: 'CO', Connecticut: 'CT', Delaware: 'DE', 'District of Columbia': 'DC', Florida: 'FL', Georgia: 'GA', Hawaii: 'HI', Idaho: 'ID', Illinois: 'IL', Indiana: 'IN', Iowa: 'IA', Kansas: 'KS', Kentucky: 'KY', Louisiana: 'LA', Maine: 'ME', Maryland: 'MD', Massachusetts: 'MA', Michigan: 'MI', Minnesota: 'MN', Mississippi: 'MS', Missouri: 'MO', Montana: 'MT', Nebraska: 'NE', Nevada: 'NV', 'New Hampshire': 'NH', 'New Jersey': 'NJ', 'New Mexico': 'NM', 'New York': 'NY', 'North Carolina': 'NC', 'North Dakota': 'ND', Ohio: 'OH', Oklahoma: 'OK', Oregon: 'OR', Pennsylvania: 'PA', 'Rhode Island': 'RI', 'South Carolina': 'SC', 'South Dakota': 'SD', Tennessee: 'TN', Texas: 'TX', Utah: 'UT', Vermont: 'VT', Virginia: 'VA', Washington: 'WA', 'West Virginia': 'WV', Wisconsin: 'WI', Wyoming: 'WY' };
const CODES = new Set(Object.values(STATES));
// Longest first so "West Virginia" wins over "Virginia".
const STATE_NAMES = Object.keys(STATES).sort((a, b) => b.length - a.length);

const squash = (s) => String(s || '').replace(/\s+/g, ' ').trim();

async function pdfText(buffer) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'contract-'));
  try {
    const file = path.join(dir, 'c.pdf');
    await fs.writeFile(file, buffer);
    return await new Promise((resolve, reject) => {
      execFile('pdftotext', ['-enc', 'UTF-8', file, '-'], { maxBuffer: 20 * 1024 * 1024, timeout: 30000 },
        (err, stdout) => (err ? reject(new Error('could not read the PDF text')) : resolve(stdout)));
    });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

function cleanAddress(raw) {
  let a = squash(raw)
    .replace(/\[Client Address\]/gi, '')
    .replace(/^\s*(client(’|')?s? )?address:\s*/i, '')
    .replace(/,?\s*(United States|USA|US)\.?$/, '')
    .trim();
  a = a.replace(/,?\s+([A-Za-z]{2}),?\s+(\d{5}(?:-\d{4})?)$/, (m, st, zip) => (CODES.has(st.toUpperCase()) ? `, ${st.toUpperCase()} ${zip}` : m));
  for (const name of STATE_NAMES) {
    const re = new RegExp(`,?\\s+${name},?(\\s+\\d{5}(?:-\\d{4})?)?$`, 'i');
    if (re.test(a)) return a.replace(re, (m, zip) => `, ${STATES[name]}${zip || ''}`);
  }
  return a;
}

/** Two-letter state, or '' when the address does not clearly show one. */
function stateOf(address) {
  const m = /[\s,]([A-Z]{2})(?:\s+\d{5}(?:-\d{4})?)?$/.exec(address || '');
  if (m && CODES.has(m[1])) return m[1];
  // "..., Ga 30291 Apt 8": the ZIP is not last.
  const z = /[\s,]([A-Za-z]{2}),?\s+\d{5}\b/.exec(address || '');
  return z && CODES.has(z[1].toUpperCase()) ? z[1].toUpperCase() : '';
}

function ratesOf(text) {
  // Line breaks differ from PDF to PDF, so match on one long line. A label
  // runs from its bullet to its colon: "• Standard Rate: 30% of all...".
  const all = [...squash(text).matchAll(/([^:%•●▪\uF0B7]{0,70}\bRate\b[^:%•●▪\uF0B7]{0,40}):\s*(\d+(?:\.\d+)?)\s?%/gi)]
    .map((m) => ({ label: m[1], pct: Number(m[2]) }));
  const pick = (re) => [...new Set(all.filter((r) => re.test(r.label)).map((r) => r.pct))];
  return {
    rate: pick(/standard/i),
    litigationRate: pick(/litigation|legal/i),
    earlyRate: pick(/early out|pre-collection|first-party/i)
  };
}

/**
 * @returns {{company:string, clients:Array<{name,address,state}>, rate:number[], litigationRate:number[], earlyRate:number[]}|null}
 *   null when this is not a client or counsel contract we recognise.
 */
function parseContract(rawText) {
  const text = String(rawText || '').replace(/[“”]/g, '"').replace(/\r/g, '');
  const counsel = /principal office at\s+([\s\S]{5,200}?)\s*\(\s*"Counsel"/i.exec(text);
  if (counsel) {
    const address = cleanAddress(counsel[1]);
    return { type: 'counsel', company: 'MSB', clients: [{ name: '', address, state: stateOf(address) }], rate: [], litigationRate: [], earlyRate: [] };
  }
  const clients = [];
  // One contract packet can hold several clients, each with its own opening.
  for (const m of text.matchAll(/NMLS\s*ID:?\s*#?\d+\s+([\s\S]{2,250}?)\s*\(\s*(?:collectively\s+)?"Client"\s*\)([\s\S]{0,400}?)Collectively\s+referred\s+to\s+as/gi)) {
    let name = squash(m[1]);
    let rest = squash(m[2]);
    const dba = /^d\/?b\/?a\b.*?(?=\s\d+\s)/i.exec(rest); // names listed after ("Client")
    if (dba) rest = rest.slice(dba[0].length);
    name = name.replace(/,?\s+and all (its|it) affiliates.*$/i, '');
    const address = cleanAddress(rest);
    if (!clients.some((c) => c.name === name && c.address === address)) clients.push({ name, address, state: stateOf(address) });
  }
  if (!clients.length) return null;
  const opening = text.slice(0, 2500);
  return { type: 'client', company: /Vegas Valley Collection/i.test(opening) ? 'VVCS' : 'MSB', clients, ...ratesOf(text) };
}

/** Last time stamp in SignWell's audit page as YYYY-MM-DD, or '' if there is none. */
function signedOn(rawText) {
  const days = [...String(rawText || '').matchAll(/([A-Z][a-z]{2})\s+(\d{1,2}),\s+(\d{4})\s+\d\d:\d\d:\d\d\s+C[SD]T/g)]
    .map((m) => new Date(`${m[1]} ${m[2]}, ${m[3]} UTC`)).filter((x) => !isNaN(x)).sort((a, b) => b - a);
  return days.length ? days[0].toISOString().slice(0, 10) : '';
}

module.exports = { signedOn, pdfText, parseContract, cleanAddress, stateOf };
