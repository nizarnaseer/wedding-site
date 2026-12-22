// api/submit-review.js — Vercel Serverless Function
// Stores client review in Upstash Redis. Auto-approved, shows instantly.

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Content-Type': 'application/json',
};

async function redis(...args) {
  const url   = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(args),
  });
  const j = await r.json();
  return j.result;
}

async function sendWhatsApp(msg) {
  let phone = process.env.PHOTOGRAPHER_PHONE;
  let fonnteToken = process.env.FONNTE_TOKEN || '';
  let openwaUrl = process.env.OPENWA_API_URL;
  let openwaKey = process.env.OPENWA_API_KEY;
  let openwaSession = process.env.OPENWA_SESSION_ID || 'default';
  let callmebotKey = process.env.CALLMEBOT_API_KEY;

  // Try to load Fonnte & WhatsApp settings from Upstash Redis first
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (url && token) {
    try {
      if (!fonnteToken) {
        const rf = await fetch(url, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(['GET', 'platform:fonnte']),
        });
        const jf = await rf.json();
        if (jf.result) {
          const fn = JSON.parse(jf.result);
          if (fn.token) fonnteToken = fn.token;
        }
      }
      const r = await fetch(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(['GET', 'whatsapp_settings']),
      });
      const j = await r.json();
      if (j.result) {
        const dbSettings = JSON.parse(j.result);
        if (dbSettings.phone) phone = dbSettings.phone;
        if (dbSettings.fonnteToken) fonnteToken = dbSettings.fonnteToken;
        if (dbSettings.openwaUrl) openwaUrl = dbSettings.openwaUrl;
        if (dbSettings.openwaKey) openwaKey = dbSettings.openwaKey;
        if (dbSettings.openwaSession) openwaSession = dbSettings.openwaSession;
        if (dbSettings.callmebotKey) callmebotKey = dbSettings.callmebotKey;
      }
    } catch (e) {
      console.warn("Failed to load whatsapp_settings from Redis:", e.message);
    }
  }

  if (!phone) return false;

  if (fonnteToken) {
    try {
      let cleanTarget = String(phone).replace(/[^0-9]/g, '');
      if (cleanTarget.startsWith('0')) cleanTarget = '60' + cleanTarget.slice(1);
      const fr = await fetch('https://api.fonnte.com/send', {
        method: 'POST',
        headers: { Authorization: fonnteToken, 'Content-Type': 'application/json' },
        body: JSON.stringify({ target: cleanTarget, message: msg, countryCode: '60' })
      });
      const fj = await fr.json().catch(() => ({}));
      if (fr.ok && fj.status !== false) return true;
    } catch (e) {
      console.error("Fonnte send error:", e.message);
    }
  }

  // --- Option A: OpenWA Integration ---
  if (openwaUrl && openwaKey) {
    try {
      const chatId = phone.includes('@') ? phone : `${phone}@c.us`;
      const endpoint = `${openwaUrl.replace(/\/$/, '')}/api/sessions/${openwaSession}/messages/send-text`;
      const r = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'X-API-Key': openwaKey,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ chatId, text: msg })
      });
      if (r.ok) return true;
    } catch (e) {
      console.error("OpenWA send error:", e.message);
    }
  }

  // --- Option B: CallMeBot Fallback ---
  if (callmebotKey) {
    try {
      const cleanPhone = phone.split('@')[0];
      const url = `https://api.callmebot.com/whatsapp.php?phone=${cleanPhone}&text=${encodeURIComponent(msg)}&apikey=${callmebotKey}`;
      const r = await fetch(url);
      if (r.ok) return true;
    } catch (e) {
      console.error("CallMeBot send error:", e.message);
    }
  }
  return false;
}

module.exports = async (req, res) => {
  Object.entries(CORS).forEach(([k, v]) => res.setHeader(k, v));
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method Not Allowed' });

  const { name, stars, text, pkg, studioSlug } = req.body || {};
  if (!name || !text) return res.status(400).json({ error: 'Missing name or text' });

  const review = {
    id:         Date.now().toString(),
    studioSlug: String(studioSlug || 'nizar-studio').toLowerCase().trim(),
    name:       String(name).slice(0, 80),
    stars:      Math.min(5, Math.max(1, parseInt(stars) || 5)),
    text:       String(text).slice(0, 500),
    pkg:        String(pkg || '').slice(0, 80),
    date:       new Date().toISOString(),
  };

  try {
    await redis('SET', `review:${review.id}`, JSON.stringify(review));
    await redis('SADD', 'review-ids', review.id);

    // Trigger WhatsApp notification for new review
    const starsStr = '⭐'.repeat(review.stars);
    const waMsg = `✍️ *New Client Review Received!*\n` +
      `━━━━━━━━━━━━━━\n` +
      `👤 Name: *${review.name}*\n` +
      `📦 Package: *${review.pkg || '—'}*\n` +
      `✨ Rating: *${starsStr}*\n` +
      `💬 Feedback: ${review.text}`;
    await sendWhatsApp(waMsg);

    return res.status(200).json({ ok: true, id: review.id });
  } catch (err) {
    console.error('submit-review error:', err.message);
    return res.status(500).json({ error: err.message });
  }
};
