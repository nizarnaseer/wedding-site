// api/gallery.js — Portfolio gallery + Client Private Galleries (with 30-day expiry & storage cleanup)
// Saves function slots on Vercel Hobby plan (all gallery ops in one)

const crypto = require('crypto');

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
};

async function redis(url, token, ...args) {
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(args),
  });
  const j = await r.json();
  return j.result;
}

async function sendEmail(to, subject, message) {
  const web3Key = process.env.WEB3FORMS_KEY || '6be870cf-b9ec-42bd-a26f-8d5f09087bf3';
  if (!web3Key || !to) return;
  try {
    await fetch('https://api.web3forms.com/submit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
      body: JSON.stringify({
        access_key: web3Key,
        to,
        subject,
        message,
        from_name: 'Nizar Naseer Studio',
      }),
    });
  } catch (e) {
    console.warn('gallery sendEmail error:', e.message);
  }
}

async function deleteCloudinaryIds(publicIds) {
  const cldName   = process.env.CLOUDINARY_CLOUD_NAME;
  const cldKey    = process.env.CLOUDINARY_API_KEY;
  const cldSecret = process.env.CLOUDINARY_API_SECRET;
  if (!cldName || !cldKey || !cldSecret || !Array.isArray(publicIds) || publicIds.length === 0) {
    return { ok: false, reason: 'Missing Cloudinary credentials or empty IDs' };
  }
  const auth = Buffer.from(`${cldKey}:${cldSecret}`).toString('base64');
  let deletedCount = 0;
  // Cloudinary allows up to 100 public_ids per delete request
  for (let i = 0; i < publicIds.length; i += 50) {
    const chunk = publicIds.slice(i, i + 50).filter(Boolean);
    if (chunk.length === 0) continue;
    const qs = chunk.map(id => `public_ids[]=${encodeURIComponent(id)}`).join('&');
    try {
      const r = await fetch(
        `https://api.cloudinary.com/v1_1/${cldName}/resources/image/upload?${qs}`,
        { method: 'DELETE', headers: { 'Authorization': `Basic ${auth}` } }
      );
      if (r.ok) deletedCount += chunk.length;
    } catch (e) {
      console.warn('Cloudinary batch delete error:', e.message);
    }
  }
  return { ok: true, deletedCount };
}

function genToken(len = 10) {
  return crypto.randomBytes(Math.ceil(len / 2)).toString('hex').slice(0, len);
}

module.exports = async (req, res) => {
  Object.entries(CORS).forEach(([k, v]) => res.setHeader(k, v));
  res.setHeader('Cache-Control', 'no-store');
  if (req.method === 'OPTIONS') return res.status(200).end();

  const url     = process.env.UPSTASH_REDIS_REST_URL;
  const token   = process.env.UPSTASH_REDIS_REST_TOKEN;
  const siteUrl = process.env.SITE_URL || 'https://weddingclicks.us';
  const photographerEmail = process.env.PHOTOGRAPHER_EMAIL || 'muhd.nizar1999@gmail.com';
  const action  = req.query?.action || req.body?.action || '';

  if (!url || !token) {
    if (action.startsWith('client_')) {
      return res.status(503).json({ error: 'Database not configured (Upstash Redis env vars missing)' });
    }
    return res.status(200).json({ albums: [] });
  }

  /* ════════════════════════════════════════════════════════════════════════
     CLIENT GALLERIES ENDPOINTS (?action=client_*)
     ════════════════════════════════════════════════════════════════════════ */

  // 1. List all client galleries (Admin)
  if (req.method === 'GET' && action === 'client_list') {
    try {
      const ids = await redis(url, token, 'SMEMBERS', 'client-gallery-ids');
      if (!ids || ids.length === 0) return res.status(200).json({ galleries: [] });

      const galleries = [];
      for (const id of ids) {
        const raw = await redis(url, token, 'GET', `client-gallery:${id}`);
        if (!raw) continue;
        const g = JSON.parse(raw);
        const expiresMs = new Date(g.expiresAt).getTime();
        const isExpired = Date.now() > expiresMs;
        const totalBytes = (g.photos || []).reduce((sum, p) => sum + (Number(p.bytes) || 0), 0);
        galleries.push({
          id: g.id,
          coupleName: g.coupleName,
          clientEmail: g.clientEmail,
          clientPhone: g.clientPhone || '',
          eventDate: g.eventDate || '',
          fullResUrl: g.fullResUrl || '',
          createdAt: g.createdAt,
          expiresAt: g.expiresAt,
          photoCount: (g.photos || []).length,
          privateCount: (g.privateIds || []).length,
          estimatedBytes: g.cleanedUp ? 0 : totalBytes,
          masterKey: g.masterKey,
          familyToken: g.familyToken,
          reminder7Sent: !!g.reminder7Sent,
          reminder2Sent: !!g.reminder2Sent,
          cleanedUp: !!g.cleanedUp,
          expired: isExpired,
          masterUrl: `${siteUrl}/client-gallery.html?id=${encodeURIComponent(g.id)}&key=${encodeURIComponent(g.masterKey)}`,
          familyUrl: `${siteUrl}/client-gallery.html?id=${encodeURIComponent(g.id)}&share=${encodeURIComponent(g.familyToken)}`,
        });
      }
      galleries.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

      // Optionally fetch live Cloudinary account usage if API key/secret are configured
      let cloudUsage = null;
      const cldName   = process.env.CLOUDINARY_CLOUD_NAME;
      const cldKey    = process.env.CLOUDINARY_API_KEY;
      const cldSecret = process.env.CLOUDINARY_API_SECRET;
      if (cldName && cldKey && cldSecret) {
        try {
          const auth = Buffer.from(`${cldKey}:${cldSecret}`).toString('base64');
          const uRes = await fetch(`https://api.cloudinary.com/v1_1/${cldName}/usage`, {
            headers: { 'Authorization': `Basic ${auth}` }
          });
          if (uRes.ok) {
            const u = await uRes.json();
            cloudUsage = {
              plan: u.plan || 'Free',
              storageBytes: u.storage?.usage || 0,
              creditsUsed: u.credits?.usage || 0,
              creditsLimit: u.credits?.limit || 25,
              bandwidthBytes: u.bandwidth?.usage || 0,
              resources: u.resources || 0,
            };
          }
        } catch (e) {}
      }

      return res.status(200).json({ galleries, cloudUsage });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  }

  // 2. Get a single client gallery (Client Master Link OR Family Share Link)
  if (req.method === 'GET' && action === 'client_get') {
    const id    = (req.query?.id || '').trim().toUpperCase();
    const key   = (req.query?.key || '').trim();
    const share = (req.query?.share || '').trim();
    if (!id) return res.status(400).json({ error: 'Missing gallery id' });

    try {
      const raw = await redis(url, token, 'GET', `client-gallery:${id}`);
      if (!raw) return res.status(404).json({ error: 'Gallery not found or has been removed.' });
      const g = JSON.parse(raw);

      let role = null;
      if (key && key === g.masterKey) role = 'client';
      else if (share && share === g.familyToken) role = 'family';

      if (!role) {
        return res.status(403).json({ error: 'Invalid or unauthorized gallery access link.' });
      }

      const isExpired = Date.now() > new Date(g.expiresAt).getTime();
      if (isExpired || g.cleanedUp) {
        return res.status(200).json({
          ok: true,
          expired: true,
          role,
          id: g.id,
          coupleName: g.coupleName,
          createdAt: g.createdAt,
          expiresAt: g.expiresAt,
          photos: [],
        });
      }

      const privateSet = new Set(g.privateIds || []);
      const allPhotos = g.photos || [];
      const visiblePhotos = role === 'client'
        ? allPhotos.map(p => ({ ...p, isPrivate: privateSet.has(p.id) }))
        : allPhotos.filter(p => !privateSet.has(p.id)).map(p => ({
            id: p.id,
            url: p.url,
            name: p.name,
            bytes: p.bytes || 0,
            isPrivate: false,
          }));

      const payload = {
        ok: true,
        expired: false,
        role,
        id: g.id,
        coupleName: g.coupleName,
        eventDate: g.eventDate || '',
        createdAt: g.createdAt,
        expiresAt: g.expiresAt,
        totalPhotos: allPhotos.length,
        privateCount: privateSet.size,
        photos: visiblePhotos,
      };

      if (role === 'client') {
        payload.fullResUrl = g.fullResUrl || '';
        payload.familyShareUrl = g.familyToken
          ? `${siteUrl}/client-gallery.html?id=${encodeURIComponent(g.id)}&share=${encodeURIComponent(g.familyToken)}`
          : '';
      }

      return res.status(200).json(payload);
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  }

  // 2b. Client generates (or regenerates) a Family Share Link
  if (req.method === 'POST' && action === 'client_generate_family_link') {
    const { id, key, regenerate } = req.body || {};
    if (!id || !key) return res.status(400).json({ error: 'Missing id or key' });
    try {
      const raw = await redis(url, token, 'GET', `client-gallery:${id.toUpperCase()}`);
      if (!raw) return res.status(404).json({ error: 'Gallery not found' });
      const g = JSON.parse(raw);

      if (key !== g.masterKey) return res.status(403).json({ error: 'Only the client master link can generate a family link' });
      if (Date.now() > new Date(g.expiresAt).getTime()) return res.status(410).json({ error: 'Gallery has expired' });

      if (!g.familyToken || regenerate) {
        g.familyToken = genToken(14);
        await redis(url, token, 'SET', `client-gallery:${g.id}`, JSON.stringify(g));
      }

      const familyShareUrl = `${siteUrl}/client-gallery.html?id=${encodeURIComponent(g.id)}&share=${encodeURIComponent(g.familyToken)}`;
      return res.status(200).json({ ok: true, familyShareUrl, familyToken: g.familyToken });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  }

  // 3. Create a new client gallery & email the client
  if (req.method === 'POST' && action === 'client_create') {
    const { coupleName, clientEmail, clientPhone, eventDate, fullResUrl, photos, validityDays } = req.body || {};
    if (!coupleName || !clientEmail || !Array.isArray(photos) || photos.length === 0) {
      return res.status(400).json({ error: 'Missing coupleName, clientEmail, or photos' });
    }

    try {
      const id = 'GAL-' + genToken(6).toUpperCase();
      const masterKey = genToken(14);
      const familyToken = genToken(14);
      const days = Math.max(1, Math.min(365, parseInt(validityDays, 10) || 30));
      const now = new Date();
      const expiresAt = new Date(now.getTime() + days * 86400000);

      const cleanPhotos = photos.map((p, idx) => ({
        id: p.id || `ph_${idx + 1}_${genToken(4)}`,
        url: p.url,
        publicId: p.publicId || '',
        bytes: Number(p.bytes) || 0,
        name: p.name || `Photo_${String(idx + 1).padStart(3, '0')}.jpg`,
      }));

      const galleryObj = {
        id,
        coupleName: coupleName.trim(),
        clientEmail: clientEmail.trim(),
        clientPhone: (clientPhone || '').trim(),
        eventDate: (eventDate || '').trim(),
        fullResUrl: (fullResUrl || '').trim(),
        photos: cleanPhotos,
        privateIds: [],
        masterKey,
        familyToken,
        createdAt: now.toISOString(),
        expiresAt: expiresAt.toISOString(),
        reminder7Sent: false,
        reminder2Sent: false,
        cleanedUp: false,
      };

      await redis(url, token, 'SET', `client-gallery:${id}`, JSON.stringify(galleryObj));
      await redis(url, token, 'SADD', 'client-gallery-ids', id);

      const masterUrl = `${siteUrl}/client-gallery.html?id=${encodeURIComponent(id)}&key=${encodeURIComponent(masterKey)}`;
      const familyUrl = `${siteUrl}/client-gallery.html?id=${encodeURIComponent(id)}&share=${encodeURIComponent(familyToken)}`;
      const expFormatted = expiresAt.toLocaleDateString('en-MY', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });

      const emailSub = `📸 Your Wedding Photos Are Ready! — ${galleryObj.coupleName} (${id})`;
      const emailBody =
        `Assalamualaikum & Congratulations ${galleryObj.coupleName}!\n\n` +
        `Your private wedding gallery (${cleanPhotos.length} photos) from Nizar Naseer Studio is now ready to view and download.\n\n` +
        `👉 Open Your Private Gallery:\n${masterUrl}\n\n` +
        `⏳ IMPORTANT — ${days}-Day Access Window:\n` +
        `Your gallery link will remain active until ${expFormatted} (you will see a live countdown on the page, and we will send email reminders 7 days and 2 days before expiry).\n\n` +
        `🔒 Privacy & Family Sharing:\n` +
        `Inside your link, you can mark any personal/private photos as PRIVATE, and click "Share with Family" to generate a separate family link that hides your private selections!\n\n` +
        (galleryObj.fullResUrl ? `📦 Full-Res Print Originals Link:\n${galleryObj.fullResUrl}\n\n` : '') +
        `Thank you for trusting Nizar Naseer Studio to capture your memories!\n` +
        `Website: ${siteUrl}`;

      await sendEmail(galleryObj.clientEmail, emailSub, emailBody);
      if (photographerEmail && photographerEmail !== galleryObj.clientEmail) {
        await sendEmail(photographerEmail, `[SENT] ${emailSub}`, `Sent to: ${galleryObj.clientEmail}\nMaster Link: ${masterUrl}\nFamily Link: ${familyUrl}\n\n` + emailBody);
      }

      return res.status(200).json({ ok: true, id, masterUrl, familyUrl, expiresAt: galleryObj.expiresAt });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  }

  // 4. Client updates private photo selections
  if (req.method === 'POST' && action === 'client_privacy') {
    const { id, key, photoIds, makePrivate, privateIds } = req.body || {};
    if (!id || !key) return res.status(400).json({ error: 'Missing id or key' });

    try {
      const raw = await redis(url, token, 'GET', `client-gallery:${id.toUpperCase()}`);
      if (!raw) return res.status(404).json({ error: 'Gallery not found' });
      const g = JSON.parse(raw);

      if (key !== g.masterKey) return res.status(403).json({ error: 'Only the client master link can modify privacy' });
      if (Date.now() > new Date(g.expiresAt).getTime()) return res.status(410).json({ error: 'Gallery has expired' });

      const validIds = new Set((g.photos || []).map(p => p.id));
      let nextPrivate = new Set(g.privateIds || []);

      if (Array.isArray(privateIds)) {
        nextPrivate = new Set(privateIds.filter(pid => validIds.has(pid)));
      } else if (Array.isArray(photoIds)) {
        for (const pid of photoIds) {
          if (!validIds.has(pid)) continue;
          if (makePrivate) nextPrivate.add(pid);
          else nextPrivate.delete(pid);
        }
      }

      g.privateIds = Array.from(nextPrivate);
      await redis(url, token, 'SET', `client-gallery:${g.id}`, JSON.stringify(g));
      return res.status(200).json({ ok: true, privateIds: g.privateIds });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  }

  // 5. Admin extends gallery expiry
  if (req.method === 'POST' && action === 'client_extend') {
    const { id, days } = req.body || {};
    if (!id) return res.status(400).json({ error: 'Missing gallery id' });
    const addDays = Math.max(1, Math.min(90, parseInt(days, 10) || 7));
    try {
      const raw = await redis(url, token, 'GET', `client-gallery:${id.toUpperCase()}`);
      if (!raw) return res.status(404).json({ error: 'Gallery not found' });
      const g = JSON.parse(raw);
      if (g.cleanedUp) return res.status(400).json({ error: 'Photos were already cleaned up after expiry.' });

      const baseMs = Math.max(Date.now(), new Date(g.expiresAt).getTime());
      const nextExp = new Date(baseMs + addDays * 86400000);
      g.expiresAt = nextExp.toISOString();
      const daysLeft = Math.ceil((nextExp.getTime() - Date.now()) / 86400000);
      if (daysLeft > 7) g.reminder7Sent = false;
      if (daysLeft > 2) g.reminder2Sent = false;

      await redis(url, token, 'SET', `client-gallery:${g.id}`, JSON.stringify(g));
      return res.status(200).json({ ok: true, expiresAt: g.expiresAt });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  }

  // 6. Admin deletes a client gallery + frees Cloudinary storage
  if ((req.method === 'DELETE' || req.method === 'POST') && action === 'client_delete') {
    const id = (req.query?.id || req.body?.id || '').trim().toUpperCase();
    if (!id) return res.status(400).json({ error: 'Missing gallery id' });
    try {
      const raw = await redis(url, token, 'GET', `client-gallery:${id}`);
      let cldResult = { ok: false };
      if (raw) {
        const g = JSON.parse(raw);
        const publicIds = (g.photos || []).map(p => p.publicId).filter(Boolean);
        cldResult = await deleteCloudinaryIds(publicIds);
      }
      await redis(url, token, 'DEL', `client-gallery:${id}`);
      await redis(url, token, 'SREM', 'client-gallery-ids', id);
      return res.status(200).json({ ok: true, cldResult });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  }

  /* ════════════════════════════════════════════════════════════════════════
     EXISTING PORTFOLIO GALLERY & BANNER CONFIG ENDPOINTS
     ════════════════════════════════════════════════════════════════════════ */

  // GET — load gallery OR banner config
  if (req.method === 'GET') {
    try {
      if (action === 'banner-config') {
        const cfg = await redis(url, token, 'GET', 'banner_config');
        return res.status(200).json(cfg ? JSON.parse(cfg) : { studioVisible: true });
      }
      const result = await redis(url, token, 'GET', 'gallery');
      if (result) return res.status(200).json(JSON.parse(result));
      return res.status(200).json({ albums: [] });
    } catch (err) {
      return res.status(200).json({ albums: [] });
    }
  }

  // POST — save gallery OR banner config
  if (req.method === 'POST') {
    const { albums, studioVisible } = req.body || {};
    if (action === 'banner-config') {
      await redis(url, token, 'SET', 'banner_config', JSON.stringify({ studioVisible }));
      return res.status(200).json({ ok: true });
    }
    if (!albums) return res.status(400).json({ error: 'Missing albums' });
    try {
      const result = await redis(url, token, 'SET', 'gallery', JSON.stringify({ albums }));
      if (result === 'OK') return res.status(200).json({ ok: true });
      throw new Error(JSON.stringify(result));
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  }

  // DELETE — remove single image from Cloudinary
  if (req.method === 'DELETE') {
    const { publicId } = req.body || {};
    if (!publicId) return res.status(400).json({ error: 'Missing publicId' });
    const result = await deleteCloudinaryIds([publicId]);
    if (!result.ok && result.reason) {
      return res.status(200).json({ ok: false, reason: result.reason });
    }
    return res.status(200).json({ ok: true, deleted: result.deletedCount });
  }

  return res.status(405).json({ error: 'Method not allowed' });
};
