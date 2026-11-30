// Kirana Voice Ledger - zero-dependency Node server.
// Run: node server.js   (PORT env overrides 3000)
'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn } = require('node:child_process');

const PORT = Number(process.env.PORT) || 3000;
const API_KEY = process.env.ANTHROPIC_API_KEY || '';
const API_MODEL = process.env.CLAUDE_MODEL || 'claude-sonnet-5-5';
const CLI_BIN = process.env.CLAUDE_BIN || 'claude';
// Reading handwriting is harder than parsing one sentence, so photo scans use a
// stronger model by default. Override with CLAUDE_SCAN_MODEL.
const SCAN_MODEL = process.env.CLAUDE_SCAN_MODEL || 'claude-sonnet-5-5';
const TIMEOUT_MS = 60_000;
const BACKEND = API_KEY ? 'api' : 'cli';

// ---------------------------------------------------------------------------
// The single Claude call. Takes a prompt (and optional JSON schema for the API
// path), returns the model's raw text. Swap backends here only.
// ---------------------------------------------------------------------------
// `image` is optional: { mediaType: 'image/jpeg', data: <base64> }.
async function askClaude(prompt, schema, image) {
  return BACKEND === 'api' ? askViaApi(prompt, schema, image) : askViaCli(prompt, image);
}

async function askViaApi(prompt, schema, image) {
  const content = image
    ? [{ type: 'image', source: { type: 'base64', media_type: image.mediaType, data: image.data } },
       { type: 'text', text: prompt }]
    : prompt;
  const body = {
    model: image ? SCAN_MODEL : API_MODEL,
    max_tokens: image ? 6000 : 2000,
    output_config: { effort: 'low' },
    messages: [{ role: 'user', content }],
  };
  if (schema) body.output_config.format = { type: 'json_schema', schema };

  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': API_KEY,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(`Anthropic API ${res.status}: ${data?.error?.message || 'request failed'}`);
  }
  if (data.stop_reason === 'refusal') throw new Error('Claude declined this request');
  if (data.stop_reason === 'max_tokens') throw new Error('Claude response was cut off');
  const text = (data.content || []).filter(b => b.type === 'text').map(b => b.text).join('');
  if (!text) throw new Error('Empty response from Claude');
  return text;
}

function askViaCli(prompt, image) {
  // The CLI has no image argument, so a photo is written to a private temp
  // folder and Claude is allowed to Read just that folder.
  let workDir = os.tmpdir();
  let args = ['-p', prompt, '--model', 'sonnet', '--output-format', 'json'];
  let cleanup = () => {};
  if (image) {
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kirana-scan-'));
    const file = path.join(workDir, 'khata.' + (image.mediaType === 'image/png' ? 'png' : image.mediaType === 'image/webp' ? 'webp' : 'jpg'));
    fs.writeFileSync(file, Buffer.from(image.data, 'base64'));
    args = ['-p', `First read the image file at ${file}. It is the photo this task is about.\n\n${prompt}`,
      '--model', 'sonnet', '--output-format', 'json', '--allowedTools', 'Read'];
    cleanup = () => fs.rm(workDir, { recursive: true, force: true }, () => {});
  }
  return new Promise((resolve, reject) => {
    let child;
    try {
      child = spawn(CLI_BIN, args, {
        cwd: workDir,               // keep the CLI away from project files
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
      });
    } catch (e) {
      cleanup();
      return reject(new Error(`Could not start Claude CLI: ${e.message}`));
    }
    let out = '';
    let err = '';
    let done = false;
    const finish = (fn, arg) => { if (!done) { done = true; clearTimeout(timer); cleanup(); fn(arg); } };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(reject, new Error(`Claude CLI timed out after ${TIMEOUT_MS / 1000}s`));
    }, TIMEOUT_MS);

    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    child.on('error', e => finish(reject, new Error(
      e.code === 'ENOENT' ? `Claude CLI not found ("${CLI_BIN}"). Install Claude Code or set ANTHROPIC_API_KEY.` : `Claude CLI error: ${e.message}`)));
    child.on('close', code => {
      let parsed;
      try { parsed = JSON.parse(out); } catch {
        return finish(reject, new Error(`Claude CLI exited ${code}: ${(err || out).trim().slice(0, 300) || 'no output'}`));
      }
      if (parsed.is_error || typeof parsed.result !== 'string') {
        return finish(reject, new Error(`Claude CLI error: ${String(parsed.result || parsed.subtype || 'unknown').slice(0, 300)}`));
      }
      finish(resolve, parsed.result);
    });
  });
}

// Pull a JSON object out of model text, tolerating ```json fences and chatter.
function extractJson(text) {
  let t = String(text).trim();
  const fence = t.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) t = fence[1].trim();
  try { return JSON.parse(t); } catch { /* fall through */ }
  const start = t.indexOf('{');
  const end = t.lastIndexOf('}');
  if (start !== -1 && end > start) return JSON.parse(t.slice(start, end + 1));
  throw new Error('Claude did not return JSON');
}

// ---------------------------------------------------------------------------
// Ledger parsing
// ---------------------------------------------------------------------------
const PARSE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['ok', 'customer', 'type', 'amount', 'items', 'summary', 'question'],
  properties: {
    ok: { type: 'boolean' },
    customer: { type: 'string' },
    type: { type: 'string', enum: ['credit', 'payment', 'none'] },
    amount: { type: 'number' },
    items: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['name', 'qty'],
        properties: { name: { type: 'string' }, qty: { type: 'string' } },
      },
    },
    summary: { type: 'string' },
    question: { type: 'string' },
  },
};

function parsePrompt(transcript, customers, balances) {
  return `You convert a kirana (small Indian grocery shop) owner's spoken note into one ledger entry.
The note came from speech recognition in Indian English, so it may be rough: misheard names, numbers as words ("three forty" = 340, "do sau" = 200), "kilo"/"kg", Hindi words like udhaar (credit), "le gaya" (took), "diya"/"de diya"/"jama" (paid). Silently repair obvious recognition errors.

Existing customers: ${JSON.stringify(customers)}
What each customer currently owes, in rupees: ${JSON.stringify(balances)}
If the note plainly refers to one of these people (e.g. "Ramesh bhai" or "Ramesh" for "Rameshbhai", small spelling differences), use that exact existing name. Otherwise use a clean, title-cased new name.

Entry types:
- "credit": the customer took goods on credit (udhaar) and owes money. List the items.
- "payment": the customer paid money back. items must be [].

Rules:
- amount is the total in rupees as a number. Never invent or compute an amount from guessed prices; it must be stated.
- One exception: if the note says the customer settled everything without giving a number ("all clear", "paid in full", "cleared the account", "hisaab clear", "pura de diya", "sab jama"), make it a "payment" for exactly the amount that customer currently owes from the list above, with summary like "Sunita Aunty paid ₹1,135 — account cleared". If that customer is not in the list or owes nothing, ask instead.
- items: [{"name": "sugar", "qty": "2 kg"}], short lowercase names, qty as spoken ("1 packet", "2 kg"); use "" for qty if none given.
- summary: one short line, e.g. "Rameshbhai took sugar 2 kg and oil 1 packet — ₹340 on credit" or "Rameshbhai paid ₹200".
- If there is no customer name, or no amount, or the note is not a ledger entry at all, set ok=false and put one short, friendly question to the shopkeeper in "question" (e.g. "How much did Rameshbhai pay?"). Do not guess.
- When ok=true, question is "". When ok=false, use customer "", type "none", amount 0, items [], summary "".

Reply with ONLY a JSON object, no prose, no code fences:
{"ok": boolean, "customer": string, "type": "credit"|"payment"|"none", "amount": number, "items": [{"name": string, "qty": string}], "summary": string, "question": string}

Shopkeeper's note: ${JSON.stringify(transcript)}`;
}

function normalizeEntry(raw) {
  const ask = q => ({ ok: false, question: String(q || 'Could you say that again with the customer name and amount?').trim() });
  if (!raw || typeof raw !== 'object') return ask();
  if (raw.ok === false) return ask(raw.question);
  const customer = String(raw.customer || '').trim();
  const amount = Math.round(Number(raw.amount) * 100) / 100;
  const type = raw.type === 'payment' ? 'payment' : raw.type === 'credit' ? 'credit' : null;
  if (!customer) return ask('Which customer is this for?');
  if (!type) return ask(`Did ${customer} take goods on credit, or pay money?`);
  if (!Number.isFinite(amount) || amount <= 0) return ask(`What was the amount for ${customer}?`);
  const items = type === 'payment' ? [] : (Array.isArray(raw.items) ? raw.items : [])
    .filter(i => i && i.name)
    .map(i => ({ name: String(i.name).trim(), qty: String(i.qty || '').trim() }));
  const summary = String(raw.summary || '').trim() ||
    (type === 'payment' ? `${customer} paid ₹${amount}` : `${customer} took goods — ₹${amount} on credit`);
  return { ok: true, customer, type, amount, items, summary };
}

async function handleParse(body) {
  const transcript = String(body.transcript || '').trim().slice(0, 1000);
  const customers = Array.isArray(body.customers)
    ? body.customers.filter(c => typeof c === 'string').map(c => c.slice(0, 80)).slice(0, 200)
    : [];
  if (!transcript) return { status: 400, json: { ok: false, question: 'I did not hear anything. Please try again.' } };
  const balances = {};
  if (body.balances && typeof body.balances === 'object') {
    for (const [name, due] of Object.entries(body.balances).slice(0, 200)) {
      if (Number.isFinite(Number(due)) && Number(due) > 0) balances[String(name).slice(0, 80)] = Number(due);
    }
  }
  const text = await askClaude(parsePrompt(transcript, customers, balances), PARSE_SCHEMA);
  return { status: 200, json: normalizeEntry(extractJson(text)) };
}

// ---------------------------------------------------------------------------
// Photo of a paper khata page -> several ledger entries
// ---------------------------------------------------------------------------
const SCAN_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['entries', 'note'],
  properties: {
    entries: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['customer', 'type', 'amount', 'items', 'unclear'],
        properties: {
          customer: { type: 'string' },
          type: { type: 'string', enum: ['credit', 'payment'] },
          amount: { type: 'number' },
          items: PARSE_SCHEMA.properties.items,
          unclear: { type: 'boolean' },
        },
      },
    },
    note: { type: 'string' },
  },
};

function scanPrompt(customers) {
  return `This photo shows a page from a kirana (small Indian grocery shop) owner's handwritten credit book (khata / udhaar book). Read it and list every ledger line you can see, top to bottom.

Existing customers in the app: ${JSON.stringify(customers)}
If a written name plainly refers to one of these people (small spelling differences, "Ramesh bhai" for "Rameshbhai"), use that exact existing name. Otherwise use a clean, title-cased name as written.

For each line:
- customer: the person's name.
- type: "credit" if they took goods on udhaar and owe money; "payment" if the line records money they paid back (words like paid, jama, received, diya, a minus sign, or an amount in a "paid" column).
- amount: the rupee amount written on that line, as a number. Copy what is written; never compute, total or guess an amount.
- items: goods on that line as [{"name": "sugar", "qty": "2 kg"}], short lowercase names; [] for payments or when none are written.
- unclear: true if you are not confident about the name, the amount or the type for that line (smudged, ambiguous digit, cut off). Still give your best reading.

Skip headings, dates, page totals and running balances; only individual entries. The text may be English, Hindi or Gujarati, in any script; write names and items in English letters.
If the photo is not a ledger page or nothing is readable, return "entries": [] and say why in "note". Otherwise use "note" for one short remark about anything the shopkeeper should double-check, or "".

Reply with ONLY a JSON object, no prose, no code fences:
{"entries": [{"customer": string, "type": "credit"|"payment", "amount": number, "items": [{"name": string, "qty": string}], "unclear": boolean}], "note": string}`;
}

const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'];

async function handleScan(body) {
  const mediaType = String(body.mediaType || '');
  const data = String(body.image || '').replace(/^data:[^,]*,/, '');
  const customers = Array.isArray(body.customers)
    ? body.customers.filter(c => typeof c === 'string').map(c => c.slice(0, 80)).slice(0, 200)
    : [];
  if (!IMAGE_TYPES.includes(mediaType) || !data || !/^[A-Za-z0-9+/=]+$/.test(data)) {
    return { status: 400, json: { ok: false, error: 'Send a JPEG, PNG or WebP photo.' } };
  }
  const text = await askClaude(scanPrompt(customers), SCAN_SCHEMA, { mediaType, data });
  const raw = extractJson(text);
  const entries = (Array.isArray(raw.entries) ? raw.entries : []).map(e => {
    const n = normalizeEntry({ ...e, ok: true });
    return n.ok ? { customer: n.customer, type: n.type, amount: n.amount, items: n.items, unclear: e.unclear === true } : null;
  }).filter(Boolean).slice(0, 100);
  return { status: 200, json: { ok: true, entries, note: String(raw.note || '').trim() } };
}

// ---------------------------------------------------------------------------
// Reminder message
// ---------------------------------------------------------------------------
const REMINDER_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['opening', 'closing'],
  properties: { opening: { type: 'string' }, closing: { type: 'string' } },
};

const inr = n => '₹' + Number(n).toLocaleString('en-IN', { maximumFractionDigits: 2 });

// The reminder is a small bill laid out for WhatsApp (*bold*, one line per
// entry). Every figure and line is built here from the saved entries; Claude
// only writes the warm opening and closing lines around it.
async function handleReminder(body) {
  const customer = String(body.customer || '').trim().slice(0, 80);
  const balance = Number(body.balance);
  if (!customer || !Number.isFinite(balance) || balance <= 0) {
    return { status: 400, json: { error: 'customer and a positive balance are required' } };
  }

  // Unsettled history from the app: [{ date, type, amount, items }].
  const history = (Array.isArray(body.history) ? body.history : []).slice(-40).map(h => ({
    date: String(h.date || '').replace(/[*_~`\n]/g, '').slice(0, 20),
    type: h.type === 'payment' ? 'payment' : 'credit',
    amount: Number(h.amount),
    items: String(h.items || '').replace(/[*_~`\n]/g, '').slice(0, 200),
  })).filter(h => Number.isFinite(h.amount) && h.amount > 0);
  const taken = history.filter(h => h.type === 'credit').reduce((t, h) => t + h.amount, 0);
  const paid = history.filter(h => h.type === 'payment').reduce((t, h) => t + h.amount, 0);
  // Only show the breakdown when it adds up to the balance the app is showing.
  const useHistory = history.length > 0 && Math.abs(taken - paid - balance) < 0.01;

  const bill = [];
  if (useHistory) {
    bill.push('*Your khata*');
    for (const h of history) {
      bill.push(h.type === 'credit'
        ? `🛒 ${h.date} · ${h.items || 'Goods'} · ${inr(h.amount)}`
        : `✅ ${h.date} · Paid · ${inr(h.amount)}`);
    }
    bill.push('', `Total: ${inr(taken)}`);
    if (paid > 0) bill.push(`Paid: ${inr(paid)}`);
  }
  bill.push(`*Balance due: ${inr(balance)}*`);

  let opening = `Namaste ${customer} ji 🙏`;
  let closing = 'Please pay whenever convenient. Thank you!';
  let fallback = true;
  const prompt = `A friendly neighbourhood kirana shopkeeper is sending a regular customer a WhatsApp payment reminder. The bill itself (items, amounts, balance) is added separately; you write only two short lines around it.
Customer: ${JSON.stringify(customer)}
Situation: ${useHistory && paid > 0 ? 'they have already paid part of what they owe' : 'they have not paid anything on this bill yet'}; some amount is still due.
- "opening": starts with "Namaste ${customer} ji", then at most 8 more warm words${useHistory && paid > 0 ? ' (you may thank them for the part payment)' : ''}. Use this same greeting for everyone; never choose one based on what the name suggests about religion or community.
- "closing": one polite sentence, at most 14 words, asking them to pay the balance when convenient, never pushy.
Neither line may contain any number, amount, date, time word (today, yesterday, recently), item name or the ₹ sign. Plain English, at most one emoji in total, no asterisks.
Reply with ONLY a JSON object, no code fences: {"opening": "...", "closing": "..."}`;
  try {
    const out = extractJson(await askClaude(prompt, REMINDER_SCHEMA));
    const clean = v => String(v || '').replace(/[*_~`]/g, '').replace(/\s+/g, ' ').trim();
    const o = clean(out.opening), c = clean(out.closing);
    const ok = v => v && v.length <= 160 && !/[0-9₹]/.test(v);
    if (ok(o) && ok(c) && o.toLowerCase().startsWith('namaste')) { opening = o; closing = c; fallback = false; }
    else console.error('[reminder] wording rejected, using template lines');
  } catch (e) {
    console.error('[reminder] Claude failed, using template lines:', e.message);
  }
  const message = [opening, '', ...bill, '', closing, '– Your kirana store'].join('\n');
  return { status: 200, json: fallback ? { message, fallback: true } : { message } };
}

// ---------------------------------------------------------------------------
// HTTP plumbing
// ---------------------------------------------------------------------------
function readJson(req, limit = 100_000) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', chunk => {
      data += chunk;
      if (data.length > limit) { reject(new Error('Body too large')); req.destroy(); }
    });
    req.on('end', () => {
      try { resolve(data ? JSON.parse(data) : {}); } catch { reject(new Error('Invalid JSON body')); }
    });
    req.on('error', reject);
  });
}

function send(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(body);
}

const routes = { '/api/parse': handleParse, '/api/reminder': handleReminder, '/api/scan': handleScan };

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');

  if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
    fs.readFile(path.join(__dirname, 'index.html'), (err, buf) => {
      if (err) { res.writeHead(500); return res.end('index.html missing'); }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(buf);
    });
    return;
  }

  const handler = routes[url.pathname];
  if (!handler) return send(res, 404, { error: 'Not found' });
  if (req.method !== 'POST') return send(res, 405, { error: 'Use POST' });

  const t0 = Date.now();
  let body;
  try { body = await readJson(req, url.pathname === '/api/scan' ? 8_000_000 : 100_000); } catch (e) { return send(res, 400, { ok: false, error: e.message }); }
  try {
    const { status, json } = await handler(body);
    console.log(`[${url.pathname}] ${status} in ${Date.now() - t0}ms`);
    send(res, status, json);
  } catch (e) {
    console.error(`[${url.pathname}] failed in ${Date.now() - t0}ms:`, e.message);
    send(res, 502, { ok: false, error: `Claude call failed: ${e.message}` });
  }
});

server.listen(PORT, () => {
  console.log(`Kirana Voice Ledger running at http://localhost:${PORT}`);
  console.log(BACKEND === 'api'
    ? `Claude backend: Anthropic Messages API (model ${API_MODEL}; photo scans use ${SCAN_MODEL})`
    : `Claude backend: local Claude Code CLI ("${CLI_BIN} -p ... --model sonnet"). Set ANTHROPIC_API_KEY to use the API instead.`);
});
