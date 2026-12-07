// POST /api/contact — contact form handler for this site.
// Validates a small form, throttles by IP, caps total volume per day, and emails
// the message to the owner through Resend with the visitor's address as Reply-To.
//
// Env: RESEND_API_KEY (required), CONTACT_TO (default below), CONTACT_FROM.
//      GUARD (optional D1 binding): shared daily counter across the owner's sites.
//      Without GUARD the handler still works, but only the per-IP throttle applies.

const SITE_NAME = 'AstraEmail';
const DEFAULT_TO = 'nftgamal@gmail.com';
const DEFAULT_FROM = 'AstraEmail <noreply@astraemail.com>';
const MAX = { name: 120, email: 200, subject: 160, message: 5000 };
const MIN_FILL_MS = 2500;
const RATE_WINDOW_S = 60;
const MAX_BODY_BYTES = 16 * 1024;
// Volume ceilings. The Resend account these forms send through is shared with the
// AstraEmail signup codes, so the form budget stays well under the account quota.
// Each can be overridden per project with the matching CONTACT_*_CAP var.
const DAILY_CAP = 20; // per site, per UTC day
const GLOBAL_DAILY_CAP = 50; // all sites, per UTC day
const MONTHLY_CAP = 1500; // all sites, per UTC calendar month

const JSON_HEADERS = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'no-store',
};

function reply(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });
}

function clean(value, max) {
  if (typeof value !== 'string') return '';
  return value.replace(/\r\n/g, '\n').trim().slice(0, max);
}

function validEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(value);
}

async function throttled(ip) {
  if (!ip || typeof caches === 'undefined') return false;
  const key = new Request(`https://contact-throttle.invalid/${encodeURIComponent(ip)}`);
  const hit = await caches.default.match(key);
  if (hit) return true;
  await caches.default.put(
    key,
    new Response('1', { headers: { 'cache-control': `max-age=${RATE_WINDOW_S}` } })
  );
  return false;
}

function utcDay(now = Date.now()) {
  return new Date(now).toISOString().slice(0, 10);
}

function utcMonth(now = Date.now()) {
  return new Date(now).toISOString().slice(0, 7);
}

// Read at most MAX_BODY_BYTES of the request body, streaming, so a huge payload
// is never buffered in full.
async function readBody(request) {
  const declared = Number(request.headers.get('content-length') || 0);
  if (declared && declared > MAX_BODY_BYTES) return { tooLarge: true };
  if (!request.body) return { bytes: new Uint8Array(0) };
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_BODY_BYTES) {
      try {
        await reader.cancel();
      } catch {}
      return { tooLarge: true };
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes };
}

async function parseForm(request, bytes, contentType) {
  if (contentType.includes('application/json')) {
    const parsed = JSON.parse(new TextDecoder().decode(bytes));
    return parsed && typeof parsed === 'object' ? parsed : {};
  }
  if (contentType.includes('application/x-www-form-urlencoded')) {
    return Object.fromEntries(new URLSearchParams(new TextDecoder().decode(bytes)));
  }
  const form = await new Request(request.url, {
    method: 'POST',
    headers: { 'content-type': contentType },
    body: bytes,
  }).formData();
  return Object.fromEntries(form.entries());
}

const GUARD_DDL =
  'CREATE TABLE IF NOT EXISTS contact_guard (' +
  'day TEXT NOT NULL, scope TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, ' +
  'PRIMARY KEY (day, scope))';

// Count one attempt against the shared daily budget and return the new count.
// The increment happens before the send, so a burst can only under-send, never
// overshoot the cap.
async function bump(env, day, scope) {
  const upsert =
    'INSERT INTO contact_guard (day, scope, n) VALUES (?, ?, 1) ' +
    'ON CONFLICT(day, scope) DO UPDATE SET n = n + 1';
  const read = 'SELECT n FROM contact_guard WHERE day = ? AND scope = ?';
  const run = async () => {
    await env.GUARD.prepare(upsert).bind(day, scope).run();
    const row = await env.GUARD.prepare(read).bind(day, scope).first();
    return row ? Number(row.n) : null;
  };
  try {
    return await run();
  } catch (error) {
    const text = String((error && error.message) || error || '');
    if (/no such table/i.test(text)) {
      await env.GUARD.exec(GUARD_DDL);
      return await run();
    }
    throw error;
  }
}

export async function onRequestOptions() {
  return new Response(null, { status: 204, headers: JSON_HEADERS });
}

export async function onRequestPost({ request, env }) {
  const contentType = request.headers.get('content-type') || '';

  const body = await readBody(request);
  if (body.tooLarge) {
    return reply({ ok: false, error: 'That message is too long to send.' }, 413);
  }

  let data = {};
  try {
    data = await parseForm(request, body.bytes, contentType);
  } catch {
    return reply({ ok: false, error: 'Could not read the form.' }, 400);
  }

  // Bots that fill the hidden field, or submit instantly, get a quiet success.
  const trap = clean(data.website || data.company || '', 200);
  const elapsed = Number(data.elapsed || 0);
  if (trap || (elapsed > 0 && elapsed < MIN_FILL_MS)) {
    return reply({ ok: true });
  }

  const name = clean(data.name, MAX.name);
  const email = clean(data.email, MAX.email);
  const subject = clean(data.subject, MAX.subject).replace(/[\r\n]+/g, ' ');
  const message = clean(data.message, MAX.message);

  if (!name || name.length < 2) return reply({ ok: false, error: 'Please add your name.' }, 422);
  if (!validEmail(email)) return reply({ ok: false, error: 'Please add a valid email address.' }, 422);
  if (message.length < 10) {
    return reply({ ok: false, error: 'Please write a little more in your message.' }, 422);
  }

  const ip = request.headers.get('cf-connecting-ip') || '';
  if (await throttled(ip)) {
    return reply({ ok: false, error: 'Too many messages just now. Please try again in a minute.' }, 429);
  }

  // Hard daily cap, shared across the owner's sites through the GUARD database.
  // If the guard is unavailable we fail open rather than block real messages.
  if (env.GUARD) {
    try {
      const siteCap = Number(env.CONTACT_DAILY_CAP) || DAILY_CAP;
      const globalCap = Number(env.CONTACT_GLOBAL_DAILY_CAP) || GLOBAL_DAILY_CAP;
      const monthCap = Number(env.CONTACT_MONTHLY_CAP) || MONTHLY_CAP;
      const siteCount = await bump(env, utcDay(), SITE_NAME);
      const allCount = await bump(env, utcDay(), 'all');
      const monthCount = await bump(env, utcMonth(), 'month');
      if (
        (siteCount && siteCount > siteCap) ||
        (allCount && allCount > globalCap) ||
        (monthCount && monthCount > monthCap)
      ) {
        console.warn('contact: cap reached', SITE_NAME, siteCount, allCount, monthCount);
        return reply(
          {
            ok: false,
            error: 'The form is not accepting messages right now. Please email us directly.',
          },
          429
        );
      }
    } catch (error) {
      console.error('contact: guard unavailable', (error && error.message) || error);
    }
  }

  const apiKey = env.RESEND_API_KEY;
  if (!apiKey) {
    console.error('contact: RESEND_API_KEY missing');
    return reply({ ok: false, error: 'The form is not configured yet. Please email us directly.' }, 500);
  }

  const to = env.CONTACT_TO || DEFAULT_TO;
  const from = env.CONTACT_FROM || DEFAULT_FROM;
  const line = subject ? `${subject}` : 'New contact form message';
  const text = [
    `${line}`,
    '',
    `Name: ${name}`,
    `Email: ${email}`,
    `Page: ${clean(data.page, 300) || '(unknown)'}`,
    '',
    message,
    '',
    `-- sent from the ${SITE_NAME} contact form`,
  ].join('\n');

  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${apiKey}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      from,
      to: [to],
      reply_to: email,
      subject: `[${SITE_NAME}] ${line}`.slice(0, 200),
      text,
    }),
  });

  if (!response.ok) {
    let detail = '';
    try {
      const payload = await response.json();
      detail = payload.message || payload.error || '';
    } catch {}
    console.error('contact: resend failed', response.status, detail);
    return reply({ ok: false, error: 'Could not send the message right now. Please email us directly.' }, 502);
  }

  return reply({ ok: true });
}
