// "Someone watched your video" emails, like Loom's view notifications.
// Sent through Resend's HTTP API. Nothing is sent until these exist:
//   RESEND_API_KEY  (secret)  the key from resend.com
//   NOTIFY_EMAIL    (secret)  where the emails go
//   NOTIFY_FROM     (optional) sender; defaults to Resend's shared test sender,
//                   which can only deliver to the email you signed up with.
import { esc, urlsFor } from './views.js';

const DEFAULT_FROM = 'Vidpitch <onboarding@resend.dev>';

/** "Chrome on Mac", "Safari on iPhone". Empty when the browser is unknown. */
export function describeDevice(ua = '') {
  const browser =
    /Edg\//.test(ua) ? 'Edge'
      : /OPR\/|Opera/.test(ua) ? 'Opera'
        : /Firefox\/|FxiOS/.test(ua) ? 'Firefox'
          : /Chrome\/|CriOS/.test(ua) ? 'Chrome'
            : /Safari\//.test(ua) ? 'Safari' : '';
  const os =
    /iPhone/.test(ua) ? 'iPhone'
      : /iPad/.test(ua) ? 'iPad'
        : /Android/.test(ua) ? 'Android'
          : /Mac OS X|Macintosh/.test(ua) ? 'Mac'
            : /Windows/.test(ua) ? 'Windows'
              : /CrOS/.test(ua) ? 'Chromebook'
                : /Linux/.test(ua) ? 'Linux' : '';
  if (browser && os) return `${browser} on ${os}`;
  return browser || os;
}

/** "Lagos, Nigeria" from Cloudflare's request.cf data. Empty when unknown. */
export function describePlace(cf = {}) {
  let country = '';
  if (cf.country && cf.country !== 'XX' && cf.country !== 'T1') {
    try { country = new Intl.DisplayNames(['en'], { type: 'region' }).of(cf.country) || cf.country; }
    catch { country = cf.country; }
  }
  return [cf.city, country].filter(Boolean).join(', ');
}

/** Subject, HTML and plain text for one view. Inline styles only: email clients strip the rest. */
export function viewEmail(cfg, video, {
  place = '', device = '', viewNumber = 1, source = '', network = '', name = '', email = '', forwarded = false,
} = {}) {
  const { shareUrl, ogUrl } = urlsFor(cfg, video);
  const named = name && !forwarded;
  const who = named ? name : place ? `Someone in ${place}` : 'Someone';
  const subject = forwarded ? `Someone opened the link you sent ${name}` : `${who} watched "${video.title}"`;
  const headline = forwarded ? `Someone opened the link you sent ${name}` : `${who} just watched your video`;
  const count = viewNumber === 1 ? 'This is its first view' : `That makes ${viewNumber} views`;
  const details = forwarded ? `It may have been forwarded. ${count}` : count;
  const rows = [
    name ? ['Sent to', email ? `${name} (${email})` : name] : null,
    source ? ['Came from', source] : null,
    place ? ['Where', place] : null,
    device ? ['Device', device] : null,
    network ? ['Network', network] : null,
  ].filter(Boolean);

const font = "font-family:Inter,-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
  const html = `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(subject)}</title></head>
<body style="margin:0;padding:0;background:#f7f8f9">
<div style="display:none;max-height:0;overflow:hidden">${esc(details)}.</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f7f8f9">
<tr><td align="center" style="padding:32px 16px">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#ffffff;border-radius:16px;border:1px solid #e7e8eb">
  <tr><td style="padding:28px 32px 0;${font}">
    <div style="font-size:15px;font-weight:700;color:#292a2e;letter-spacing:-0.01em">Vidpitch</div>
  </td></tr>
  <tr><td style="padding:24px 32px 0;${font}">
    <h1 style="margin:0;font-size:22px;line-height:1.3;font-weight:700;color:#292a2e;letter-spacing:-0.015em">${esc(headline)}</h1>
    <p style="margin:8px 0 0;font-size:15px;line-height:1.5;color:#505258">${esc(details)}.</p>
  </td></tr>
  ${rows.length ? `<tr><td style="padding:20px 32px 0">
    <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="${font};font-size:14px;line-height:1.45;border-top:1px solid #e7e8eb">
    ${rows.map(([k, v]) => `<tr><td style="padding:9px 12px 9px 0;color:#6b6e76;white-space:nowrap;vertical-align:top;border-bottom:1px solid #e7e8eb;width:96px">${esc(k)}</td><td style="padding:9px 0;color:#292a2e;font-weight:500;border-bottom:1px solid #e7e8eb">${esc(v)}</td></tr>`).join('')}
    </table>
  </td></tr>` : ''}
  <tr><td style="padding:24px 32px 0">
    <a href="${esc(shareUrl)}" target="_blank" style="display:block;text-decoration:none">
      <img src="${esc(ogUrl)}" width="456" alt="${esc(video.title)}" style="display:block;width:100%;max-width:456px;height:auto;border:0;border-radius:12px;background:#f1f2f4">
    </a>
    <p style="margin:12px 0 0;${font};font-size:15px;line-height:1.4;font-weight:600;color:#292a2e">${esc(video.title)}</p>
  </td></tr>
  <tr><td style="padding:24px 32px 32px;${font}">
    <a href="${esc(shareUrl)}" target="_blank" style="display:inline-block;padding:12px 20px;border-radius:10px;background:#1868db;color:#ffffff;font-size:15px;font-weight:600;text-decoration:none">View video</a>
  </td></tr>
  </table>
  <p style="margin:16px 0 0;${font};font-size:12px;line-height:1.5;color:#6b6e76">You get this email each time someone new watches one of your videos.</p>
</td></tr>
</table>
</body></html>`;

  const text = `${headline}: "${video.title}".\n${details}.\n${rows.map(([k, v]) => `${k}: ${v}`).join('\n')}\n\nView video: ${shareUrl}\n`;
  return { subject, html, text };
}

/** Sends the email. Returns false (and logs why) instead of throwing. */
export async function sendViewEmail(env, message) {
  if (!env.RESEND_API_KEY || !env.NOTIFY_EMAIL) return false;
  try {
    const res = await fetch(env.RESEND_API_URL || 'https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: env.NOTIFY_FROM || DEFAULT_FROM,
        to: [env.NOTIFY_EMAIL],
        subject: message.subject,
        html: message.html,
        text: message.text,
      }),
    });
    if (!res.ok) {
      console.error('View email failed', res.status, (await res.text()).slice(0, 300));
      return false;
    }
    return true;
  } catch (err) {
    console.error('View email failed', err.message);
    return false;
  }
}
