// Sends the calculation summary to the visitor and the lead to the owner.
// All input is validated and escaped on the server; the email content is built
// only from short text rows, never from raw HTML sent by the browser.

const OWNER_EMAIL = 'tsarfati.consulting@gmail.com';
const SITE_URL = 'https://tsarfati-mashkanta.com';
const ALLOWED_HOSTS = ['tsarfati-mashkanta.com', 'www.tsarfati-mashkanta.com', 'tsarfati-mashkanta.netlify.app'];
const WORLD_LABELS = { purchase: 'רכישה', general: 'כל מטרה', refi: 'מחזור משכנתה' };
const MIN_FILL_MS = 3000;          // a person needs at least a few seconds to fill the form
const RATE_LIMIT = { windowMs: 10 * 60 * 1000, max: 5 }; // per IP, per function instance

const hits = new Map();

// Only these labels and value shapes may appear in the email sent to the visitor,
// so the function can't be used to send arbitrary text from the site's domain.
const CLIENT_LABELS = new Set([
  'שווי דירה', 'משכנתה מקסימלית', 'משכנתה מבוקשת', 'משכנתה נדרשת', 'הון עצמי נדרש', 'אחוז מימון (LTV)', 'תקופה',
  'החזר חודשי משוער', 'הכנסה פנויה נדרשת', 'סכום הלוואה', 'מסלול', 'תשלום חודשי משוער',
  'סך ריבית ל-12 חודשים', 'סך ריבית ל-24 חודשים', 'לפירעון אחרי 12 חודשים', 'לפירעון אחרי 24 חודשים',
  'החזר חודשי נוכחי', 'החזר חדש משוער', 'פריסה חדשה', 'שינוי בהחזר החודשי', 'תוספת להחזר החודשי', 'חיסכון חודשי משוער', 'עלות הארכת התקופה', 'עלות נוספת משוערת', 'חיסכון כולל משוער',
  'מס רכישה משוער', 'סה״כ הון נדרש כולל מס', 'תוספת משכנתה אפשרית בלי ההלוואות',
]);
const CLIENT_TEXT_VALUES = new Set(['גרייס — ריבית בלבד', 'בלון מלא — הכל בסוף התקופה']);
const NUMERIC_VALUE = /^[+\-]?[\d,.]+(\s*[–-]\s*[\d,.]+)?\s*(₪|%|שנה)?$/;
const safeClientRow = ([k, v]) => CLIENT_LABELS.has(k) && (CLIENT_TEXT_VALUES.has(v) || NUMERIC_VALUE.test(v));

const json = (statusCode, body) => ({
  statusCode,
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
});

const esc = v => String(v ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

const clean = (v, max) => String(v ?? '').replace(/[\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, ' ').trim().slice(0, max);

// Names keep letters, spaces, apostrophes and hyphens only (no dots, digits or links)
const cleanName = v => clean(v, 60).replace(/[^\p{L}\s'\-]/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 40);

function normalizePhone(raw) {
  let d = String(raw ?? '').replace(/[^\d+]/g, '');
  if (d.startsWith('+972')) d = '0' + d.slice(4);
  else if (d.startsWith('972')) d = '0' + d.slice(3);
  return /^05\d{8}$/.test(d) ? d : null;
}

function cleanRows(rows, maxRows) {
  if (!Array.isArray(rows)) return [];
  return rows.slice(0, maxRows)
    .filter(r => Array.isArray(r) && r.length === 2)
    .map(([k, v]) => [clean(k, 60), clean(v, 120)])
    .filter(([k, v]) => k && v);
}

function hostAllowed(event) {
  const h = event.headers || {};
  const src = h.origin || h.Origin || h.referer || h.Referer || '';
  try {
    const host = new URL(src).hostname;
    return ALLOWED_HOSTS.includes(host) || /^deploy-preview-\d+--tsarfati-mashkanta\.netlify\.app$/.test(host);
  } catch { return false; }
}

function rateLimited(ip) {
  const now = Date.now();
  const list = (hits.get(ip) || []).filter(t => now - t < RATE_LIMIT.windowMs);
  list.push(now);
  hits.set(ip, list);
  return list.length > RATE_LIMIT.max;
}

const tableHtml = rows => rows.map(([k, v], i) => {
  const bg = i % 2 === 0 ? '#f0f7f6' : '#ffffff';
  const val = `<span dir="auto">${esc(v)}</span>`;
  return `<tr style="background:${bg};"><td style="padding:11px 16px;font-size:14px;color:#444;border-bottom:1px solid #e0eeec;">${esc(k)}</td><td style="padding:11px 16px;font-size:14px;font-weight:700;color:#1a5c52;text-align:left;border-bottom:1px solid #e0eeec;">${val}</td></tr>`;
}).join('');

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') return json(405, { error: 'Method Not Allowed' });

  const RESEND_API_KEY = process.env.RESEND_API_KEY;
  if (!RESEND_API_KEY) {
    console.error('send-email: RESEND_API_KEY is not set');
    return json(500, { error: 'server' });
  }

  if (!hostAllowed(event)) return json(403, { error: 'forbidden' });

  const ip = (event.headers && (event.headers['x-nf-client-connection-ip'] || event.headers['x-forwarded-for'])) || 'unknown';
  if (rateLimited(String(ip).split(',')[0].trim())) return json(429, { error: 'rate' });

  if ((event.body || '').length > 20000) return json(413, { error: 'too large' });

  let p;
  try { p = JSON.parse(event.body); } catch { return json(400, { error: 'invalid' }); }

  // Bot signals: hidden field filled, or the page was open only a moment.
  // Such leads still reach the owner (flagged), but get no email of their own.
  const suspicious = !!p.website || typeof p.elapsedMs !== 'number' || p.elapsedMs < MIN_FILL_MS;

  const rawName = clean(p.fullName, 60);
  const fullName = cleanName(rawName) || 'פונה מהמחשבון';
  const phone = normalizePhone(p.phone);
  const email = clean(p.email, 120).toLowerCase();
  const emailOk = /^[^\s@<>"']+@[^\s@<>"']+\.[a-z]{2,}$/i.test(email);
  const world = WORLD_LABELS[p.world] ? p.world : null;
  const consent = p.consent === true;

  if (rawName.length < 2 || !phone || (email && !emailOk) || !world || !consent) {
    return json(400, { error: 'invalid' });
  }

  const firstName = fullName.split(/\s+/)[0];
  const rows = cleanRows(p.rows, 16);            // results shown on the page
  const clientRows = rows.filter(safeClientRow); // only known, numeric rows go to the visitor
  const ownerRows = cleanRows(p.ownerRows, 24);  // extra inputs, owner only
  const sourceRows = cleanRows(p.source, 8);     // campaign / UTM, owner only
  const today = new Date().toLocaleDateString('he-IL', { timeZone: 'Asia/Jerusalem' });
  const consentAt = new Date().toLocaleString('he-IL', { timeZone: 'Asia/Jerusalem' });
  const logoUrl = `${SITE_URL}/img/logo-email.png`;
  const isCredit = world === 'general';

  const clientHtml = `<!DOCTYPE html>
<html lang="he" dir="rtl">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:20px 0;background:#f0f4f3;font-family:Arial,Helvetica,sans-serif;direction:rtl;">
<div style="max-width:560px;margin:0 auto;background:#fff;border-radius:16px;overflow:hidden;box-shadow:0 6px 30px rgba(0,0,0,0.10);">
  <div style="background:#fff;padding:24px 20px 18px;text-align:center;border-bottom:2px solid #e8f0ef;">
    <img src="${logoUrl}" width="200" alt="צרפתי ייעוץ משכנתאות ופיננסים" style="display:block;margin:0 auto;">
  </div>
  <div style="background:#1a5c52;padding:16px 24px;text-align:center;">
    <h2 style="margin:0;font-size:18px;color:#fff;">סיכום חישוב – ${esc(WORLD_LABELS[world])}</h2>
    <p style="margin:5px 0 0;font-size:12px;color:rgba(255,255,255,0.75);">עבור: ${esc(fullName)} &nbsp;|&nbsp; ${esc(today)}</p>
  </div>
  <div style="padding:20px 24px 10px;">
    <p style="margin:0 0 8px;font-size:14px;color:#333;line-height:1.8;">שלום ${esc(firstName)},</p>
    <p style="margin:0 0 8px;font-size:14px;color:#333;line-height:1.8;">זה סיכום החישוב שביצעת באתר. החישוב מבוסס על הנחות ממוצעות ונותן תמונה ראשונית. נחזור אליך בהקדם עם בדיקה אישית.</p>
  </div>
  <div style="padding:12px 18px;">
    <table style="width:100%;border-collapse:collapse;border:1px solid #d0e8e4;">
      <tr><td style="background:#1a5c52;color:#fff;padding:11px 16px;font-size:13px;font-weight:700;">פרטי החישוב</td><td style="background:#1a5c52;color:#fff;padding:11px 16px;font-size:13px;font-weight:700;text-align:left;">ערך</td></tr>
      ${tableHtml(clientRows)}
    </table>
  </div>
  <div style="margin:4px 18px 14px;background:#fffbf0;border:1px solid #ffe0b2;border-radius:8px;padding:10px 14px;font-size:11px;color:#777;line-height:1.7;text-align:center;">
    * החישוב מבוסס על הנחות ממוצעות ואינו מהווה התחייבות או הצעת מחיר.${isCredit ? '<br>אי עמידה בפירעון ההלוואה עלולה לגרור חיוב בריבית פיגורים והליכי הוצאה לפועל.' : ''}
  </div>
  <div style="padding:6px 18px 26px;text-align:center;">
    <a href="https://wa.me/972544998889?text=${encodeURIComponent('היי אופיר, השתמשתי במחשבון המשכנתה ואשמח לשיחת ייעוץ')}" style="display:inline-block;background:#e8622a;color:#fff;padding:14px 36px;border-radius:10px;text-decoration:none;font-weight:700;font-size:15px;">💬 דבר עם אופיר בוואטסאפ</a>
  </div>
  <div style="background:#1a5c52;padding:16px 20px;text-align:center;color:rgba(255,255,255,0.75);font-size:11px;line-height:2;">
    054-499-8889 &nbsp;|&nbsp; ${OWNER_EMAIL}<br>
    נעמי שמר 5, קריית אונו &nbsp;|&nbsp; <a href="https://www.tsarfaticonsulting.com" style="color:rgba(255,255,255,0.9);text-decoration:underline;">www.tsarfaticonsulting.com</a><br>
    <a href="${SITE_URL}/privacy.html" style="color:rgba(255,255,255,0.75);text-decoration:underline;">מדיניות פרטיות</a>
  </div>
</div>
</body></html>`;

  const waText = encodeURIComponent(`היי ${firstName}, ראיתי שביצעת חישוב במחשבון המשכנתה שלי. אשמח לעזור!`);
  const section = (title, list) => list.length ? `<h3 style="color:#1a5c52;font-size:15px;margin:18px 0 6px;">${title}</h3><table style="width:100%;border-collapse:collapse;">${tableHtml(list)}</table>` : '';

  const ownerHtml = `<!DOCTYPE html>
<html lang="he" dir="rtl">
<head><meta charset="UTF-8"></head>
<body style="font-family:Arial,sans-serif;direction:rtl;padding:20px;background:#f5f5f5;">
  <div style="max-width:560px;margin:0 auto;background:#fff;border-radius:10px;padding:24px;border-right:5px solid #1a5c52;">
    <h2 style="color:#1a5c52;margin-top:0;">🔔 ליד חדש – ${esc(WORLD_LABELS[world])}</h2>
    ${suspicious ? '<p style="background:#fff4f0;border:1px solid #ff6f40;border-radius:6px;padding:8px 12px;color:#9a3412;font-size:13px;">⚠️ ייתכן שזו פנייה אוטומטית (בוט): הטופס נשלח מהר מאוד או ששדה נסתר מולא. כדאי לוודא לפני שמתקשרים.</p>' : ''}
    <table cellpadding="8" cellspacing="0" style="width:100%;border-collapse:collapse;">
      <tr style="background:#f0f7f6;"><td style="font-weight:700;width:110px;">שם</td><td>${esc(fullName)}</td></tr>
      <tr><td style="font-weight:700;">נייד</td><td><a href="tel:${phone}">${phone}</a></td></tr>
      <tr style="background:#f0f7f6;"><td style="font-weight:700;">מייל</td><td>${email ? `<a href="mailto:${esc(email)}">${esc(email)}</a>` : 'לא נמסר'}</td></tr>
      <tr><td style="font-weight:700;">הסכמה</td><td>אישר/ה יצירת קשר · ${esc(consentAt)}</td></tr>
    </table>
    ${section('מה הגולש הזין', ownerRows)}
    ${section('התוצאות שהוצגו לו', rows)}
    ${section('מקור הגעה', sourceRows)}
    <div style="margin-top:18px;text-align:center;">
      <a href="https://wa.me/972${phone.slice(1)}?text=${waText}" style="display:inline-block;background:#25d366;color:#fff;padding:10px 24px;border-radius:6px;text-decoration:none;font-weight:700;">📱 שלח וואטסאפ ל${esc(firstName)}</a>
    </div>
  </div>
</body></html>`;

  async function sendMail(to, subject, html, replyTo) {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + RESEND_API_KEY },
      body: JSON.stringify({ from: 'Tsarfati Mortgage <noreply@tsarfati-mashkanta.com>', to: [to], subject, html, ...(replyTo ? { reply_to: replyTo } : {}) }),
    });
    if (!res.ok) throw new Error('Resend ' + res.status + ': ' + await res.text());
    return res.json();
  }

  // The lead to the owner comes first: if it arrives, the request succeeded.
  try {
    await sendMail(OWNER_EMAIL, `${suspicious ? '[לבדיקה] ' : ''}ליד חדש — ${fullName} — ${WORLD_LABELS[world]}`, ownerHtml, email || undefined);
  } catch (err) {
    console.error('send-email owner:', err.message);
    return json(502, { error: 'send' });
  }
  if (!email || suspicious || !clientRows.length) return json(200, { success: true, clientMail: false });
  try {
    await sendMail(email, 'סיכום החישוב שלך — צרפתי ייעוץ משכנתאות', clientHtml, OWNER_EMAIL);
  } catch (err) {
    console.error('send-email client:', err.message);
    return json(200, { success: true, clientMail: false });
  }
  return json(200, { success: true, clientMail: true });
};
