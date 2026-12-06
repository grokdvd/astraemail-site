// POST /api/contact — contact form handler for this site.
// Validates a small form, throttles by IP, and emails the message to the owner
// through Resend with the visitor's address as Reply-To.
//
// Env: RESEND_API_KEY (required), CONTACT_TO (default below), CONTACT_FROM.

const SITE_NAME = 'AstraEmail';
const DEFAULT_TO = 'nftgamal@gmail.com';
const DEFAULT_FROM = 'AstraEmail <noreply@astraemail.com>';
const MAX = { name: 120, email: 200, subject: 160, message: 5000 };
const MIN_FILL_MS = 2500;
const RATE_WINDOW_S = 60;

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

export async function onRequestOptions() {
  return new Response(null, { status: 204, headers: JSON_HEADERS });
}

export async function onRequestPost({ request, env }) {
  const contentType = request.headers.get('content-type') || '';
  let data = {};
  try {
    if (contentType.includes('application/json')) {
      data = (await request.json()) || {};
    } else {
      const form = await request.formData();
      data = Object.fromEntries(form.entries());
    }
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
  const subject = clean(data.subject, MAX.subject);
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
