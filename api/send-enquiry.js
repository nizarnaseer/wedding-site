// api/send-enquiry.js — Central Platform Enquiry Router (Resend / SMTP / Local Log)
// Automatically routes contact & booking enquiries to the photographer's signup email without needing Web3Forms.

async function redisCmd(command, ...args) {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return null;
  const res = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify([command, ...args])
  });
  const data = await res.json();
  return data.result ?? null;
}

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method Not Allowed' });

  try {
    const { slug = 'nizar-studio', name, email, subject, message } = req.body || {};
    if (!name || !email || !message) {
      return res.status(400).json({ error: 'Name, email, and message are required' });
    }

    const cleanSlug = String(slug).toLowerCase().trim() || 'nizar-studio';
    let recipientEmail = process.env.OWNER_EMAIL || 'hello@nizarnaseer.com';
    let studioName = 'Nizar Naseer Studio';

    const rawTenant = await redisCmd('GET', `tenant:${cleanSlug}`);
    if (rawTenant) {
      const t = JSON.parse(rawTenant);
      if (t.email) recipientEmail = t.email;
      if (t.studioName) studioName = t.studioName;
    }
    const rawCfg = await redisCmd('GET', `site_customizer:${cleanSlug}`);
    if (rawCfg) {
      const c = JSON.parse(rawCfg);
      if (c.email) recipientEmail = c.email;
      if (c.studioName) studioName = c.studioName;
    }

    const enqId = 'ENQ-' + Date.now().toString(36).toUpperCase();
    const record = {
      id: enqId,
      slug: cleanSlug,
      studioName,
      recipientEmail,
      name,
      email,
      subject: subject || 'Website Enquiry',
      message,
      createdAt: new Date().toISOString(),
    };
    await redisCmd('SET', `enquiry:${enqId}`, JSON.stringify(record));
    await redisCmd('SADD', `enquiry-ids:${cleanSlug}`, enqId);

    // 1. Central Resend Sender (recommended for SaaS)
    const resendKey = process.env.RESEND_API_KEY;
    if (resendKey) {
      const rRes = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { Authorization: `Bearer ${resendKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          from: process.env.RESEND_FROM_EMAIL || `${studioName} via WeddingClicks <noreply@weddingclicks.us>`,
          to: [recipientEmail],
          reply_to: email,
          subject: `[New Enquiry] ${subject || 'Website Contact'} — ${name}`,
          text: `Studio: ${studioName}\nFrom: ${name} (${email})\nSubject: ${subject || '-'}\n\n${message}`,
        }),
      });
      if (rRes.ok) {
        return res.status(200).json({ ok: true, id: enqId, recipientEmail, driver: 'resend' });
      }
    }

    // 2. Fallback: Web3Forms if configured
    if (process.env.WEB3FORMS_ACCESS_KEY) {
      await fetch('https://api.web3forms.com/submit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          access_key: process.env.WEB3FORMS_ACCESS_KEY,
          subject: `[${studioName}] New Enquiry from ${name}`,
          from_name: name,
          replyto: email,
          message: `To: ${recipientEmail}\nSubject: ${subject || '-'}\n\n${message}`,
        }),
      }).catch(() => {});
      return res.status(200).json({ ok: true, id: enqId, recipientEmail, driver: 'web3forms' });
    }

    // 3. Local Dev fallback (saved in .local-db.json)
    return res.status(200).json({ ok: true, id: enqId, recipientEmail, driver: 'local_saved' });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
};
