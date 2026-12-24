/**
 * Contract activity: SignWell -> Slack + Google Drive (replaces 3 Zaps)
 * ---------------------------------------------------------------------------
 * SignWell calls POST /signwell/webhook on this service.
 *   document_viewed    -> "Contract Viewed" post in Slack
 *   document_completed -> "Contract Signed" post + PDF in Slack, PDF to Drive,
 *                         client added to the client database sheet
 *
 * CONTRACT_ACTIVITY_MODE
 *   off  (default) nothing listens
 *   test posts go to CONTRACT_ACTIVITY_TEST_CHANNEL with no @channel, and
 *        PDFs go to the Drive test folder. Safe to run beside Zapier.
 *   live posts go to the real channel and folder
 *
 * Other env: DRIVE_UPLOAD_URL, DRIVE_UPLOAD_SECRET (see apps-script/), PORT.
 */

const http = require('http');
const crypto = require('crypto');
const axios = require('axios');
const { pdfText, parseContract, signedOn, cleanAddress, stateOf } = require('./contractDetails');

const API = 'https://www.signwell.com/api/v1';
const MAX_BODY = 5 * 1024 * 1024;
// In test mode Zapier still files the real PDF. Wait for it so the sheet links
// to that copy and not to the test folder.
const TEST_SHEET_WAIT_MS = 3 * 60 * 1000;
const VIEW_REPEAT_MS = 60 * 1000; // SignWell often fires two views at once
const DRIVE_LINK = 'https://drive.google.com/drive/folders/1Ud2jHiYdHPDWnLSwoS88ZaiX_km4lU8V';
// The Google script files client contracts here, by company.
const COMPANY_FOLDERS = {
  MSB: '<https://drive.google.com/drive/folders/1ejP341GsAyr84VeLP5x3DRsixCAlyoKm|MSB Contracts>',
  VVCS: '<https://drive.google.com/drive/folders/1XVHKmRGVCRMKKx3qP_n7MSbHZn5U2sa1|Vegas Valley Contracts>'
};

const mode = () => (process.env.CONTRACT_ACTIVITY_MODE || 'off').toLowerCase();
const signwell = () => ({ headers: { 'X-Api-Key': process.env.SIGNWELL_API_KEY }, timeout: 30000 });

// Staff and contractor agreements carry pay details, so only documents that
// are clearly client or counsel contracts get their PDF posted in Slack.
// Everything is still saved to Drive.
// Staff agreement names can include pay, so Slack never shows them.
function slackName(name, isClient = isClientContract(name)) {
  return isClient ? name : 'Staff or other agreement (name hidden, see SignWell)';
}

function isClientContract(name) {
  const n = String(name || '').replace(/_/g, ' ');
  return /\bclient contract\b|\bcollection (service )?agreement\b|\bforwarding counsel\b/i.test(n)
    || /^(MSB|VVCS|VV) contract /i.test(n);
}

const esc = (s) => String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** State and address lines. Leaves out whatever the contract does not show. */
function placeLines(clients) {
  const c = (clients || []).find((x) => x.address);
  if (!c) return '';
  const more = clients.length - 1;
  return (c.state ? `\n:round_pushpin: *State:* ${esc(c.state)}` : '') +
    `\n:house: ${esc(c.address)}` + (more ? ` _(and ${more} more location${more > 1 ? 's' : ''})_` : '');
}

// SignWell's viewed alert has no address, so the bot stores it when it sends
// the contract. Contracts sent another way have none until they are signed.
function viewedText(doc, signer) {
  const address = isClientContract(doc.name) ? cleanAddress((doc.metadata || {}).client_address) : '';
  return `:eyes: *Contract Viewed*\n*Document:* ${esc(slackName(doc.name))}\n*Viewed by:* ${esc(signer.email || signer.name || 'unknown')}` +
    placeLines([{ address, state: stateOf(address) }]);
}

/** 'MSB' or 'VVCS' for a client contract, '' for law firms, staff and anything unread. */
function clientCompany(details) {
  return details && details.type === 'client' && COMPANY_FOLDERS[details.company] ? details.company : '';
}

function signedText(doc, isLive, details = null) {
  const who = (doc.recipients || []).map((r) => r.email).filter(Boolean).join(', ');
  return `:writing_hand: *Contract Signed*${isLive ? ' | <!channel>' : ''}\n\n` +
    `:page_facing_up: ${esc(slackName(doc.name, isClientContract(doc.name) || !!details))}\n:bust_in_silhouette: ${esc(who)}` +
    `${placeLines(details && details.clients)}\n\n` +
    ':white_check_mark: PDF attached\n:file_folder: Drive: ' +
    (clientCompany(details) ? COMPANY_FOLDERS[details.company] : `${DRIVE_LINK}\n\n_Move to the right folder during next sort._`);
}

const pct = (list) => list.map((n) => `${n}%`).join(' / ');

/** One sheet row per client in the contract. */
function sheetRows(details) {
  return details.clients.map((c) => {
    const notes = [];
    if (!c.address) notes.push('Contract has no client address');
    else if (!c.state) notes.push('Contract does not show a US state');
    if (!details.rate.length) notes.push('Rate not found, check the contract');
    if (details.rate.length > 1) notes.push('More than one standard rate, see the contract');
    if (details.earlyRate.length) notes.push(`Also has a first-party early collection rate of ${pct(details.earlyRate)}`);
    if (!details.litigationRate.length) notes.push('No litigation rate in contract');
    return { name: c.name, address: c.address, state: c.state, rate: pct(details.rate), litigationRate: pct(details.litigationRate), notes: notes.join('. ') };
  });
}

/** SignWell's own download name when it sends one, else "<document>_<signer>.pdf". */
function pdfName(doc, disposition) {
  const m = /filename="?([^";]+\.pdf)"?/i.exec(disposition || '');
  if (m) return m[1].replace(/[\/\\:*?"<>|]/g, '_');
  const signer = ((doc.recipients || [])[0] || {}).name || '';
  return `${doc.name}_${signer.toLowerCase()}`.replace(/[\/\\:*?"<>|\s]+/g, '_').replace(/_+$/, '') + '.pdf';
}

function hashMatches(event, hookIds) {
  const given = Buffer.from(String(event.hash || ''));
  return hookIds.some((id) => {
    const want = Buffer.from(crypto.createHmac('sha256', id).update(`${event.type}@${event.time}`).digest('hex'));
    return want.length === given.length && crypto.timingSafeEqual(want, given);
  });
}

async function withRetry(label, fn, waits = [2000, 10000, 60000]) {
  for (let i = 0; ; i++) {
    try { return await fn(); } catch (e) {
      console.error(`[Activity] ${label} failed (try ${i + 1}): ${e.message}`);
      if (i >= waits.length) throw e;
      await new Promise((r) => setTimeout(r, waits[i]));
    }
  }
}

/** The Google script that saves PDFs and adds rows to the client sheet. */
async function callScript(body) {
  if (!process.env.DRIVE_UPLOAD_URL || !process.env.DRIVE_UPLOAD_SECRET) throw new Error('Drive upload is not set up');
  const { data } = await axios.post(process.env.DRIVE_UPLOAD_URL,
    { secret: process.env.DRIVE_UPLOAD_SECRET, ...body }, { timeout: 120000, maxBodyLength: Infinity });
  if (!data || !data.ok) throw new Error(`Google said: ${(data && data.error) || 'unexpected reply'}`);
  return data;
}

/** Real network calls. Tests pass fakes instead. */
function realDeps(getClient) {
  return {
    listHookIds: async () => {
      const { data } = await axios.get(`${API}/hooks`, signwell());
      return (Array.isArray(data) ? data : data.hooks || data.data || []).map((h) => h.id).filter(Boolean);
    },
    getDocument: async (id) => (await axios.get(`${API}/documents/${encodeURIComponent(id)}`, signwell())).data,
    getPdf: async (id) => {
      const res = await axios.get(`${API}/documents/${encodeURIComponent(id)}/completed_pdf`,
        { ...signwell(), responseType: 'arraybuffer', timeout: 60000 });
      const buffer = Buffer.from(res.data);
      if (buffer.subarray(0, 5).toString() !== '%PDF-') throw new Error('SignWell did not return a PDF');
      return { buffer, disposition: res.headers['content-disposition'] };
    },
    postMessage: (channel, text) => getClient().chat.postMessage({ channel, text, unfurl_links: false }),
    postFile: async (channel, text, buffer, filename) => {
      const slack = getClient();
      const file = { file: buffer, filename, title: filename };
      // Files can't be sent to a user ID, only to the DM it opens (test mode).
      if (/^U/.test(channel)) {
        const dm = await slack.chat.postMessage({ channel, text, unfurl_links: false });
        return slack.files.uploadV2({ ...file, channel_id: dm.channel, thread_ts: dm.ts });
      }
      return slack.files.uploadV2({ ...file, channel_id: channel, initial_comment: text });
    },
    readContract: async (buffer) => {
      const text = await pdfText(buffer);
      const details = parseContract(text);
      return details && { ...details, signedDate: signedOn(text) };
    },
    saveToDrive: ({ buffer, filename, documentId, test, company }) =>
      callScript({ filename, documentId, test, company, pdf: buffer.toString('base64') }),
    saveToSheet: (o) => callScript({ action: 'addClients', ...o })
  };
}

function createActivity(deps, { retryWaits, testSheetWaitMs = TEST_SHEET_WAIT_MS } = {}) {
  let hookIds = [];
  let hooksAt = 0;
  const recentViews = new Map();
  const signedDone = new Set();

  async function verify(event) {
    if (hookIds.length && hashMatches(event, hookIds)) return true;
    // Refresh at most every 30s so junk requests can't hammer SignWell.
    if (Date.now() - hooksAt < 30000) return false;
    hooksAt = Date.now();
    hookIds = await deps.listHookIds();
    return hashMatches(event, hookIds);
  }

  async function handle(payload) {
    const { event, data } = payload;
    const live = mode() === 'live';
    const channel = live
      ? (process.env.CONTRACT_CHANNEL_ID || 'C08HFEPLJ0K')
      : process.env.CONTRACT_ACTIVITY_TEST_CHANNEL;
    if (!channel) throw new Error('CONTRACT_ACTIVITY_TEST_CHANNEL is not set');
    const id = data.object.id;

    // The hash covers only type and time, so trust nothing else in the body:
    // read the document back from SignWell.
    const doc = await withRetry('Read document', () => deps.getDocument(id), retryWaits);

    if (event.type === 'document_viewed') {
      const email = String((event.related_signer || {}).email || '').toLowerCase();
      const signer = (doc.recipients || []).find((r) => String(r.email || '').toLowerCase() === email) || {};
      const key = `${id}:${email}`;
      const now = Date.now();
      if (now - (recentViews.get(key) || 0) < VIEW_REPEAT_MS) return 'repeat view';
      recentViews.set(key, now);
      for (const [k, t] of recentViews) if (now - t > VIEW_REPEAT_MS) recentViews.delete(k);
      await withRetry('Viewed post', () => deps.postMessage(channel, viewedText(doc, signer)), retryWaits);
      return 'viewed';
    }

    if (!/complet/i.test(doc.status || '')) return 'not completed';
    if (signedDone.has(id)) return 'already handled';
    signedDone.add(id);
    let pdf;
    try {
      pdf = await withRetry('Get PDF', () => deps.getPdf(id), retryWaits);
    } catch (e) {
      signedDone.delete(id);
      await deps.postMessage(channel, `:warning: *Contract signed, but the PDF could not be downloaded:* ${esc(slackName(doc.name))}. Get it from SignWell.`);
      throw e;
    }
    const filename = pdfName(doc, pdf.disposition);
    // An unreadable PDF must not stop the alert. Staff agreements give null.
    let details = null;
    try { details = await deps.readContract(pdf.buffer); } catch (e) { console.error('[Activity] Contract not read:', e.message); }
    // Some client contracts have unusual names, so the content counts too.
    const isClient = isClientContract(doc.name) || !!details;

    // Slack and Drive are independent: one failing must not stop the other.
    const [slack, drive] = await Promise.allSettled([
      isClient
        ? withRetry('Signed post', () => deps.postFile(channel, signedText(doc, live, details), pdf.buffer, filename), retryWaits)
        : Promise.resolve('skipped'),
      withRetry('Drive save', () => deps.saveToDrive({ buffer: pdf.buffer, filename, documentId: id, test: !live, company: clientCompany(details) }), retryWaits)
    ]);
    if (drive.status === 'rejected') {
      await deps.postMessage(channel, `:warning: *Signed contract was not saved to Drive:* ${esc(slackName(doc.name, isClient))}. Please add it by hand.`);
    }

    // Law firm agreements are not clients, so they stay out of the sheet.
    let sheet = 'skipped';
    if (isClient && !/forwarding.counsel/i.test(doc.name) && !(details && details.type === 'counsel')) {
      try {
        if (!details) throw new Error('client details could not be read from the PDF');
        if (!live && testSheetWaitMs) await new Promise((r) => setTimeout(r, testSheetWaitMs));
        const signedDate = details.signedDate || new Date(Number(event.time) * 1000 || Date.now()).toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
        const saved = await withRetry('Client sheet', () => deps.saveToSheet({ documentId: id, filename, test: !live,
          company: details.company, signedDate, clients: sheetRows(details) }), retryWaits);
        sheet = (saved && saved.result) || 'saved';
        if (saved && saved.moveError) {
          console.error('[Activity] Filing:', saved.moveError);
          await deps.postMessage(channel, `:warning: *Contract was not moved to its company folder:* ${esc(slackName(doc.name, isClient))}. Please move it by hand.`);
        }
      } catch (e) {
        console.error('[Activity] Client sheet:', e.message);
        sheet = 'failed';
        await deps.postMessage(channel, `:warning: *Client was not added to the client sheet:* ${esc(slackName(doc.name, isClient))}. Please add it by hand.`);
      }
    }
    console.log(`[Activity] Signed "${doc.name}": slack=${slack.status} drive=${drive.status} sheet=${sheet}`);
    return { slack: slack.status, drive: drive.status, sheet, filename };
  }

  function listener(req, res) {
    const reply = (code, text) => { res.writeHead(code, { 'Content-Type': 'text/plain' }); res.end(text); };
    if (req.method === 'GET' && req.url === '/health') return reply(200, `ok ${mode()}`);
    if (req.method !== 'POST' || req.url.split('?')[0] !== '/signwell/webhook') return reply(404, 'not found');
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { reply(413, 'too large'); req.destroy(); } else chunks.push(c);
    });
    req.on('end', async () => {
      if (res.writableEnded) return;
      let payload;
      try { payload = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return reply(400, 'bad json'); }
      const { event, data } = payload || {};
      if (!event || !event.type) return reply(400, 'bad event');
      try {
        if (!(await verify(event))) return reply(401, 'bad hash');
      } catch (e) {
        console.error('[Activity] Could not verify alert:', e.message);
        return reply(503, 'try again');
      }
      reply(200, 'ok');
      if (!['document_viewed', 'document_completed'].includes(event.type) || !data || !data.object || !data.object.id) return;
      handle(payload).catch((e) => console.error(`[Activity] ${event.type} not handled:`, e.message));
    });
  }

  return { handle, listener, verify };
}

let server = null;
/** Start once per process. getClient returns the current Slack client, which changes on reconnect. */
function startContractActivity(getClient) {
  if (server) return server;
  if (!['test', 'live'].includes(mode())) {
    console.log('[Activity] SignWell alerts are off (CONTRACT_ACTIVITY_MODE).');
    return null;
  }
  const port = Number(process.env.PORT || 3000);
  server = http.createServer(createActivity(realDeps(getClient)).listener);
  server.listen(port, () => console.log(`[Activity] Listening for SignWell alerts on ${port} (${mode()} mode).`));
  return server;
}

module.exports = { startContractActivity, createActivity, isClientContract, pdfName, viewedText, signedText };
