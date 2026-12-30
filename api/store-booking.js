// api/store-booking.js — Vercel Serverless Function
// Called by approve.html (approval) and app.js (new booking notification).
// Stores booking in Upstash Redis + auto-sends WhatsApp via CallMeBot.

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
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

async function sendWhatsApp(msg, targetPhone) {
  let phone = targetPhone || process.env.PHOTOGRAPHER_PHONE;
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
        if (!targetPhone && dbSettings.phone) phone = dbSettings.phone;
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

  // --- Primary: Fonnte Cloud WhatsApp API ---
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

async function sendEmail(to, subject, message) {
  const resendKey = process.env.RESEND_API_KEY;
  if (resendKey && to) {
    try {
      await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${resendKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          from: process.env.EMAIL_FROM || 'WeddingClicks <notifications@weddingclicks.us>',
          to: [to],
          subject,
          text: message,
        }),
      });
      return;
    } catch (e) {}
  }
  const web3Key = process.env.WEB3FORMS_KEY || '6be870cf-b9ec-42bd-a26f-8d5f09087bf3';
  if (!web3Key) return;
  try {
    await fetch('https://api.web3forms.com/submit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        access_key: web3Key,
        to, subject, message,
        from_name: 'WeddingClicks Studio',
      }),
    });
  } catch (e) {
    console.warn('store-booking sendEmail error:', e.message);
  }
}

// Rate limiting: max 30 requests per minute per IP
const ipRequests = new Map();
function isRateLimited(req) {
  const ip = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.socket?.remoteAddress || 'unknown';
  if (ip === 'unknown') return false;
  const now = Date.now();
  const record = ipRequests.get(ip) || { count: 0, resetAt: now + 60000 };
  if (now > record.resetAt) {
    record.count = 1;
    record.resetAt = now + 60000;
  } else {
    record.count++;
  }
  ipRequests.set(ip, record);
  return record.count > 30;
}

module.exports = async (req, res) => {
  Object.entries(CORS).forEach(([k, v]) => res.setHeader(k, v));
  if (req.method === 'OPTIONS') return res.status(200).end();

  if (isRateLimited(req)) {
    return res.status(429).json({ error: 'Too many requests. Please try again in a minute.' });
  }

  const photographerEmail = process.env.PHOTOGRAPHER_EMAIL || 'muhd.nizar1999@gmail.com';
  const photographerPhone = process.env.PHOTOGRAPHER_PHONE || '601118736810';

  // GET — list bookings or mark full payment received
  if (req.method === 'GET') {
    const { ref, action } = req.query || {};

    // 1. List all bookings stored in Redis
    if (action === 'list_all' || (!ref && !action)) {
      try {
        const ids = await redis('SMEMBERS', 'booking-ids');
        const list = [];
        if (ids && Array.isArray(ids)) {
          for (const id of ids) {
            const raw = await redis('GET', `booking:${id}`);
            if (raw) {
              try { list.push(JSON.parse(raw)); } catch {}
            }
          }
        }
        return res.status(200).json({ ok: true, bookings: list });
      } catch (e) {
        return res.status(500).json({ error: e.message });
      }
    }

    if (!ref) return res.status(400).json({ error: 'Missing ref' });
    let cleanRef = ref.trim();
    let raw = await redis('GET', `booking:${cleanRef}`);
    if (!raw) raw = await redis('GET', `booking:${cleanRef.toUpperCase()}`);
    if (!raw) raw = await redis('GET', `booking:${cleanRef.toLowerCase()}`);
    if (!raw) {
      try {
        const ids = await redis('SMEMBERS', 'booking-ids');
        if (ids && Array.isArray(ids)) {
          const matchId = ids.find(id => id.toLowerCase() === cleanRef.toLowerCase() || id.toLowerCase().includes(cleanRef.toLowerCase()));
          if (matchId) {
            cleanRef = matchId;
            raw = await redis('GET', `booking:${cleanRef}`);
          }
        }
      } catch {}
    }
    if (!raw) return res.status(404).json({ error: 'Booking not found' });
    const booking = typeof raw === 'string' ? JSON.parse(raw) : raw;

    const siteUrl = process.env.SITE_URL || 'https://weddingclicks.us';

    // 2. Mark as Full Paid -> generate and email receipt to client and photographer
    if (action === 'full_paid') {
      booking.paymentStatus = 'full_paid';
      booking.fullPaidAt = new Date().toISOString();
      booking.balance = 0;
      await redis('SET', `booking:${cleanRef}`, JSON.stringify(booking));

      const receiptUrl = `${siteUrl}/invoice?type=receipt&ref=${encodeURIComponent(booking.bookingId)}`;

      // Email receipt to client AND photographer copy
      const sub = `🧾 Official Receipt (Paid in Full): ${booking.bookingId} — Nizar Naseer Studio`;
      const msg = `Hi ${booking.clientName}!\n\nWe have received your full balance payment of RM ${(booking.totalAmount - booking.depositAmount).toLocaleString()} for ${booking.packageName}.\n\nYour session is officially 100% PAID IN FULL.\n\n📋 Booking Ref: ${booking.bookingId}\n📦 Package: ${booking.packageName}\n📅 Date: ${booking.eventDate}\n💰 Total Paid: RM ${booking.totalAmount.toLocaleString()}\n\n📄 View & Download Official Tax Receipt:\n${receiptUrl}\n\nThank you for choosing Nizar Naseer Studio!\nWhatsApp: +${photographerPhone}\nWebsite: ${siteUrl}`;

      await sendEmail(booking.clientEmail, sub, msg);
      if (photographerEmail && photographerEmail !== booking.clientEmail) {
        await sendEmail(photographerEmail, `[COPY] ${sub}`, msg);
      }

      let rawClientWa = (booking.clientPhone || '').replace(/[^0-9]/g, '');
      if (rawClientWa.startsWith('0')) rawClientWa = '60' + rawClientWa.substring(1);
      if (!rawClientWa.startsWith('60') && rawClientWa.length <= 10) rawClientWa = '60' + rawClientWa;
      const clientWaMsg = `🧾 *Official Receipt — Paid in Full!*\n━━━━━━━━━━━━━━\nAssalamualaikum ${(booking.clientName||'').split(' ')[0]}!\nYour full balance payment for *${booking.packageName}* has been received.\n\nRef: ${booking.bookingId}\nDate: ${booking.eventDate}\nTotal: RM ${booking.totalAmount.toLocaleString()}\nStatus: ✅ PAID IN FULL\n\n📄 View & Print Official Receipt:\n${receiptUrl}\n\nThank you! — Nizar Naseer Studio`;
      const clientWaUrl = `https://wa.me/${rawClientWa || photographerPhone}?text=${encodeURIComponent(clientWaMsg)}`;

      return res.status(200).json({ ok: true, booking, receiptUrl, clientWaUrl, clientWaMsg });
    }

    return res.status(200).json({ ok: true, booking });
  }

  if (req.method !== 'POST') return res.status(405).json({ error: 'Method Not Allowed' });

  const { action: postAction } = req.body || {};
  if (postAction === 'save_contract' || postAction === 'save_questionnaire') {
    const rawRef = (req.body.bookingId || req.body.ref || '').trim();
    if (!rawRef) return res.status(400).json({ error: 'Missing bookingId' });
    let cleanRef = rawRef;
    let raw = await redis('GET', `booking:${cleanRef}`);
    if (!raw) { cleanRef = rawRef.toUpperCase(); raw = await redis('GET', `booking:${cleanRef}`); }
    if (!raw) { cleanRef = rawRef.toLowerCase(); raw = await redis('GET', `booking:${cleanRef}`); }
    if (!raw) return res.status(404).json({ error: 'Booking not found' });
    const bk = JSON.parse(raw);

    if (postAction === 'save_contract') {
      bk.contractSigned = true;
      bk.contractSignedAt = new Date().toISOString();
      bk.contractSignerName = req.body.signerName || '';
      bk.contractSignerId = req.body.signerId || '';
      bk.contractSignature = req.body.signatureDataUrl || '';
      await redis('SET', `booking:${cleanRef}`, JSON.stringify(bk));
      await sendEmail(photographerEmail, `✍️ Contract Signed: ${bk.bookingId} (${bk.clientName})`, `Signer: ${bk.contractSignerName}\nSigned At: ${bk.contractSignedAt}`);
      return res.status(200).json({ ok: true, booking: bk });
    }

    if (postAction === 'save_questionnaire') {
      bk.questionnaire = req.body.questionnaire || {};
      bk.questionnaireUpdatedAt = new Date().toISOString();
      await redis('SET', `booking:${cleanRef}`, JSON.stringify(bk));
      await sendEmail(photographerEmail, `📝 Pre-Event Questionnaire Submitted: ${bk.bookingId}`, JSON.stringify(bk.questionnaire, null, 2));
      return res.status(200).json({ ok: true, booking: bk });
    }
  }

  const {
    bookingId, clientName, couple, clientEmail, clientPhone,
    packageName, eventDate, location, notes,
    totalAmount, depositAmount, datesBlock, approveLink,
    notify,   // true = new client booking, send WA to photographer
    studioSlug,
  } = req.body || {};

  // Resolve photographer email & WhatsApp automatically from tenant account when studioSlug is present
  let resolvedPhotographerEmail = photographerEmail;
  let resolvedPhotographerPhone = photographerPhone;
  if (studioSlug && studioSlug !== 'nizar-studio') {
    try {
      const tRaw = await redis('GET', `tenant:${String(studioSlug).toLowerCase()}`);
      if (tRaw) {
        const t = JSON.parse(tRaw);
        if (t.email) resolvedPhotographerEmail = t.email;
        if (t.phone) resolvedPhotographerPhone = t.phone;
      }
    } catch (e) {}
  }

  if (!bookingId || !clientEmail || !eventDate) {
    return res.status(400).json({ error: 'Missing required fields' });
  }

  const deposit = parseFloat(depositAmount) || 100;
  const total   = parseFloat(totalAmount)   || 0;
  const balance = Math.max(0, total - deposit);

  const booking = {
    bookingId,
    clientName:    clientName || '',
    couple:        couple     || '',
    clientEmail,
    clientPhone:   clientPhone || '',
    packageName:   packageName || '',
    eventDate,
    location:      location   || '',
    notes:         notes      || '',
    totalAmount:   total,
    depositAmount: deposit,
    balance,
    studioSlug:    studioSlug ? String(studioSlug).toLowerCase() : 'nizar-studio',
    paymentStatus: req.body?.paymentStatus || 'deposit_pending',
    paidAt:        req.body?.paidAt || null,
    reviewSent:    false,
    reminder7Sent: false,
    reminder1Sent: false,
    cancelSent:    false,
    storedAt:      new Date().toISOString(),
  };

  try {
    await redis('SET', `booking:${bookingId}`, JSON.stringify(booking));
    await redis('SADD', 'booking-ids', bookingId);

    // Auto-WhatsApp to photographer on new booking
    if (notify) {
      const coupleStr = couple ? `\n\uD83D\uDC51 Couple: *${couple}*` : '';
      const waMsg =
        `\uD83D\uDCF8 *New Booking Alert!*\n` +
        `\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\n` +
        `\uD83D\uDCCB Ref: *${bookingId}*\n` +
        `\uD83D\uDC64 Client: *${clientName || '—'}*${coupleStr}\n` +
        `\uD83D\uDCF1 WA: ${clientPhone || 'Not provided'}\n` +
        `\uD83D\uDCE7 Email: ${clientEmail}\n` +
        `\uD83D\uDCE6 Package: *${packageName || '—'}*\n` +
        `\uD83D\uDCB0 Price: RM ${total ? total.toLocaleString() : '—'}\n` +
        `\uD83D\uDCC5 Date: *${eventDate}*\n` +
        `\uD83D\uDCCD Location: ${location || 'Not provided'}\n` +
        `\uD83D\uDCDD Notes: ${notes || 'None'}\n` +
        `\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\u2501\n` +
        (approveLink ? `\u2705 Approve: ${approveLink}` : '');
      await sendWhatsApp(waMsg, resolvedPhotographerPhone);
      if (resolvedPhotographerEmail) {
        await sendEmail(resolvedPhotographerEmail, `New Booking: ${bookingId} (${clientName || clientEmail})`, waMsg.replace(/\*/g, ''));
      }
    }

    return res.status(200).json({ ok: true });
  } catch (err) {
    console.error('store-booking error:', err.message);
    return res.status(500).json({ error: err.message });
  }
};
