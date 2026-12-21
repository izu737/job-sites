// Works out where a view came from, from the link's tags and the page that
// sent the viewer. Email apps on phones often send nothing, so "Direct link"
// is common and honest: we only say Email or LinkedIn when we can tell.

const CHANNEL_LABEL = { email: 'Email', linkedin: 'LinkedIn', other: 'A link you shared' };

function hostOf(ref) {
  try { return new URL(ref).hostname.replace(/^www\./, '').toLowerCase(); } catch { return ''; }
}

/** From the document.referrer the player reports, plus the ?s= tag. */
export function describeSource({ tag = '', referrer = '', channel = '' } = {}) {
  const ref = String(referrer || '');
  const host = hostOf(ref);
  if (/^android-app:\/\/com\.linkedin\.android/i.test(ref) || /(^|\.)linkedin\.com$/.test(host) || host === 'lnkd.in') return 'LinkedIn';
  if (/^android-app:\/\/com\.google\.android\.gm/i.test(ref) || host === 'mail.google.com') return 'Email (Gmail)';
  // Gmail sends clicks through google.com/url. Video pages are hidden from
  // search engines, so a Google referrer here is almost always Gmail.
  if ((host === 'google.com' || /^google\.[a-z.]+$/.test(host)) && /\/url/.test(ref)) return 'Email (Gmail)';
  if (/outlook\.(live|office|office365)\.com$/.test(host) || /safelinks\.protection\.outlook\.com$/.test(host)) return 'Email (Outlook)';
  if (/(^|\.)mail\.yahoo\.com$/.test(host)) return 'Email (Yahoo)';
  if (/^android-app:\/\/com\.whatsapp/i.test(ref) || host === 'web.whatsapp.com') return 'WhatsApp';
  if (/^(x|twitter|t)\.(com|co)$/.test(host)) return 'X';
  if (/(^|\.)facebook\.com$/.test(host) || host === 'l.facebook.com' || host === 'lm.facebook.com') return 'Facebook';
  if (/(^|\.)slack\.com$/.test(host)) return 'Slack';
  const t = String(tag || channel || '').toLowerCase();
  if (t === 'email') return 'Email';
  if (t === 'li' || t === 'linkedin') return 'LinkedIn';
  if (host) return host;
  if (CHANNEL_LABEL[t]) return CHANNEL_LABEL[t];
  return 'Direct link';
}
