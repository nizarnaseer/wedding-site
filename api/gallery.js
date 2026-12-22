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

/* ── 5TB GOOGLE DRIVE OAUTH2 PARTITION DRIVER ── */
function isDriveConfigured() {
  return !!(
    process.env.GOOGLE_DRIVE_CLIENT_ID &&
    process.env.GOOGLE_DRIVE_CLIENT_SECRET &&
    process.env.GOOGLE_DRIVE_REFRESH_TOKEN
  );
}

async function getDriveAccessToken() {
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: process.env.GOOGLE_DRIVE_CLIENT_ID,
      client_secret: process.env.GOOGLE_DRIVE_CLIENT_SECRET,
      refresh_token: process.env.GOOGLE_DRIVE_REFRESH_TOKEN,
      grant_type: 'refresh_token',
    }),
  });
  const j = await r.json();
  if (!j.access_token) throw new Error('Google Drive OAuth error: ' + JSON.stringify(j));
  return j.access_token;
}

async function ensureDriveFolder(accessToken, name, parentId) {
  const safeName = String(name).replace(/'/g, "\\'");
  const qParts = [`name='${safeName}'`, `mimeType='application/vnd.google-apps.folder'`, `trashed=false`];
  if (parentId) qParts.push(`'${parentId}' in parents`);
  const searchRes = await fetch(
    `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(qParts.join(' and '))}&fields=files(id,name)`,
    { headers: { Authorization: `Bearer ${accessToken}` } }
  );
  const searchJson = await searchRes.json();
  if (searchJson.files && searchJson.files.length > 0) return searchJson.files[0].id;

  const meta = { name, mimeType: 'application/vnd.google-apps.folder' };
  if (parentId) meta.parents = [parentId];
  const createRes = await fetch('https://www.googleapis.com/drive/v3/files?fields=id', {
    method: 'POST',
    headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(meta),
  });
  const createJson = await createRes.json();
  if (!createJson.id) throw new Error('Failed to create Drive folder: ' + JSON.stringify(createJson));
  return createJson.id;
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
     5TB GOOGLE DRIVE STORAGE DRIVER (?action=drive_*)
     ════════════════════════════════════════════════════════════════════════ */
  if (req.method === 'GET' && action === 'drive_status') {
    return res.status(200).json({ ok: true, configured: isDriveConfigured() });
  }

  if (req.method === 'POST' && action === 'drive_upload') {
    if (!isDriveConfigured()) {
      return res.status(200).json({ ok: false, configured: false, reason: 'GOOGLE_DRIVE_* env vars not set' });
    }
    const { studioSlug, folderLabel, filename, base64Data, mimeType } = req.body || {};
    if (!base64Data || !filename) return res.status(400).json({ error: 'Missing file data or filename' });
    if (mimeType && !String(mimeType).startsWith('image/')) {
      return res.status(403).json({ error: 'Only image files are allowed (personal non-image backups are blocked).' });
    }
    try {
      const accessToken = await getDriveAccessToken();
      const rootId = process.env.GOOGLE_DRIVE_ROOT_FOLDER_ID || await ensureDriveFolder(accessToken, 'WeddingClicks_5TB', null);
      const studioFolderId = await ensureDriveFolder(accessToken, (studioSlug || 'nizar-studio').toLowerCase(), rootId);
      const batchFolderId = folderLabel ? await ensureDriveFolder(accessToken, folderLabel, studioFolderId) : studioFolderId;

      const boundary = 'wc_' + genToken(12);
      const cleanB64 = base64Data.replace(/^data:[^;]+;base64,/, '');
      const fileBuf = Buffer.from(cleanB64, 'base64');
      const metadata = JSON.stringify({ name: filename, parents: [batchFolderId] });

      const bodyParts = [
        Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n`),
        Buffer.from(`--${boundary}\r\nContent-Type: ${mimeType || 'image/jpeg'}\r\nContent-Transfer-Encoding: base64\r\n\r\n`),
        Buffer.from(cleanB64),
        Buffer.from(`\r\n--${boundary}--`),
      ];
      const upRes = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,size', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': `multipart/related; boundary=${boundary}`,
        },
        body: Buffer.concat(bodyParts),
      });
      const upJson = await upRes.json();
      if (!upRes.ok || !upJson.id) throw new Error(JSON.stringify(upJson));

      return res.status(200).json({
        ok: true,
        driveFileId: upJson.id,
        url: `${siteUrl}/api/gallery?action=drive_file&id=${encodeURIComponent(upJson.id)}`,
        publicId: `gdrive:${upJson.id}`,
        bytes: Number(upJson.size) || fileBuf.length,
      });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  }

  if (req.method === 'GET' && action === 'drive_file') {
    const fileId = (req.query?.id || '').trim();
    if (!fileId || !isDriveConfigured()) return res.status(404).end('Not found');
    try {
      const accessToken = await getDriveAccessToken();
      const fRes = await fetch(`https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`, {
        headers: { Authorization: `Bearer ${accessToken}` },
      });
      if (!fRes.ok) return res.status(fRes.status).end('Drive file unavailable');
      res.setHeader('Content-Type', fRes.headers.get('content-type') || 'image/jpeg');
      res.setHeader('Cache-Control', 'public, max-age=86400');
      const arrBuf = await fRes.arrayBuffer();
      return res.status(200).end(Buffer.from(arrBuf));
    } catch (err) {
      return res.status(500).end(err.message);
    }
  }

  // Unified Storage Driver (Backblaze B2 -> Google Drive 5TB -> Local Fallback) with Per-Tenant Quota Check
  if (req.method === 'POST' && action === 'storage_upload') {
    const { filename, mimeType, base64Data, studioSlug, folderLabel } = req.body || {};
    if (!filename || !base64Data) return res.status(400).json({ error: 'Missing filename or base64Data' });
    const slug = (studioSlug || 'nizar-studio').toLowerCase().replace(/[^a-z0-9-]/g, '') || 'nizar-studio';
    const cleanB64 = base64Data.replace(/^data:[^;]+;base64,/, '');
    const fileBuf = Buffer.from(cleanB64, 'base64');

    // Enforce per-tenant storage quota
    if (url && token) {
      try {
        const rawT = await redis(url, token, 'GET', `tenant:${slug}`);
        if (rawT) {
          const tenant = JSON.parse(rawT);
          const quota = Number(tenant.quotaBytes || 0);
          const used = Number(tenant.usedBytes || 0);
          if (quota > 0 && (used + fileBuf.length) > quota) {
            return res.status(403).json({ error: 'Storage quota exceeded for your current plan. Please upgrade or clean up old galleries.' });
          }
        }
      } catch (_) {}
    }

    // 1. Backblaze B2 Native API (when B2_KEY_ID, B2_APP_KEY, B2_BUCKET_ID are set)
    if (process.env.B2_KEY_ID && process.env.B2_APP_KEY && process.env.B2_BUCKET_ID) {
      try {
        const authBasic = Buffer.from(`${process.env.B2_KEY_ID}:${process.env.B2_APP_KEY}`).toString('base64');
        const authRes = await fetch('https://api.backblazeb2.com/b2api/v2/b2_authorize_account', {
          headers: { Authorization: `Basic ${authBasic}` }
        });
        const authJson = await authRes.json();
        const upUrlRes = await fetch(`${authJson.apiUrl}/b2api/v2/b2_get_upload_url`, {
          method: 'POST',
          headers: { Authorization: authJson.authorizationToken, 'Content-Type': 'application/json' },
          body: JSON.stringify({ bucketId: process.env.B2_BUCKET_ID })
        });
        const upUrlJson = await upUrlRes.json();
        const sha1 = crypto.createHash('sha1').update(fileBuf).digest('hex');
        const b2Path = `studios/${slug}/${folderLabel || 'galleries'}/${Date.now()}_${filename.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
        const b2Up = await fetch(upUrlJson.uploadUrl, {
          method: 'POST',
          headers: {
            Authorization: upUrlJson.authorizationToken,
            'X-Bz-File-Name': encodeURIComponent(b2Path),
            'Content-Type': mimeType || 'image/jpeg',
            'X-Bz-Content-Sha1': sha1
          },
          body: fileBuf
        });
        const b2Json = await b2Up.json();
        if (b2Up.ok && b2Json.fileId) {
          const publicUrl = `${authJson.downloadUrl}/file/${process.env.B2_BUCKET_NAME || 'weddingclicks'}/${b2Path}`;
          return res.status(200).json({ ok: true, driver: 'b2', url: publicUrl, publicId: `b2:${b2Json.fileId}`, bytes: fileBuf.length });
        }
      } catch (_) {}
    }

    // 2. Google Drive 5TB (when GOOGLE_DRIVE_* env vars are set)
    if (isDriveConfigured()) {
      try {
        const accessToken = await getDriveAccessToken();
        const rootId = process.env.GOOGLE_DRIVE_ROOT_FOLDER_ID || await ensureDriveFolder(accessToken, 'WeddingClicks_5TB', null);
        const studioFolderId = await ensureDriveFolder(accessToken, slug, rootId);
        const batchFolderId = folderLabel ? await ensureDriveFolder(accessToken, folderLabel, studioFolderId) : studioFolderId;
        const boundary = 'wc_' + genToken(12);
        const metadata = JSON.stringify({ name: filename, parents: [batchFolderId] });
        const upRes = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,size', {
          method: 'POST',
          headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': `multipart/related; boundary=${boundary}` },
          body: Buffer.concat([
            Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n`),
            Buffer.from(`--${boundary}\r\nContent-Type: ${mimeType || 'image/jpeg'}\r\nContent-Transfer-Encoding: base64\r\n\r\n`),
            Buffer.from(cleanB64),
            Buffer.from(`\r\n--${boundary}--`),
          ])
        });
        const upJson = await upRes.json();
        if (upRes.ok && upJson.id) {
          const siteUrl = process.env.SITE_URL || 'http://localhost:3000';
          return res.status(200).json({ ok: true, driver: 'gdrive', url: `${siteUrl}/api/gallery?action=drive_file&id=${encodeURIComponent(upJson.id)}`, publicId: `gdrive:${upJson.id}`, bytes: Number(upJson.size) || fileBuf.length });
        }
      } catch (_) {}
    }

    // 3. Local isolated folder fallback (/uploads/studios/<slug>/<folderLabel>/)
    const fs = require('fs');
    const path = require('path');
    const safeFolder = String(folderLabel || 'galleries').replace(/[^a-zA-Z0-9._-]/g, '_');
    const dir = path.join(__dirname, '..', 'uploads', 'studios', slug, safeFolder);
    fs.mkdirSync(dir, { recursive: true });
    const outName = `${Date.now()}_${filename.replace(/[^a-zA-Z0-9._-]/g, '_')}`;
    fs.writeFileSync(path.join(dir, outName), fileBuf);
    return res.status(200).json({ ok: true, driver: 'local', url: `/uploads/studios/${slug}/${safeFolder}/${outName}`, publicId: `local:${slug}/${safeFolder}/${outName}`, bytes: fileBuf.length });
  }

  /* ════════════════════════════════════════════════════════════════════════
     CLIENT GALLERIES ENDPOINTS (?action=client_*)
     ════════════════════════════════════════════════════════════════════════ */

  // 1. List all client galleries (Admin — optionally filtered by ?studio=slug)
  if (req.method === 'GET' && action === 'client_list') {
    const studioFilter = (req.query?.studio || '').trim().toLowerCase();
    try {
      const ids = await redis(url, token, 'SMEMBERS', 'client-gallery-ids');
      if (!ids || ids.length === 0) return res.status(200).json({ galleries: [] });

      const galleries = [];
      for (const id of ids) {
        const raw = await redis(url, token, 'GET', `client-gallery:${id}`);
        if (!raw) continue;
        const g = JSON.parse(raw);
        const gStudio = (g.studioSlug || 'nizar-studio').toLowerCase();
        if (studioFilter && gStudio !== studioFilter) continue;
        const isExpired = (!g.neverExpire && g.expiresAt) ? (Date.now() > new Date(g.expiresAt).getTime()) : false;
        const totalBytes = (g.photos || []).reduce((sum, p) => sum + (Number(p.bytes) || 0), 0);
        galleries.push({
          id: g.id,
          studioSlug: gStudio,
          coupleName: g.coupleName,
          clientEmail: g.clientEmail,
          clientPhone: g.clientPhone || '',
          eventDate: g.eventDate || '',
          fullResUrl: g.fullResUrl || '',
          createdAt: g.createdAt,
          expiresAt: g.expiresAt,
          neverExpire: !!g.neverExpire,
          photoCount: (g.photos || []).length,
          privateCount: (g.privateIds || []).length,
          estimatedBytes: g.cleanedUp ? 0 : totalBytes,
          masterKey: g.masterKey,
          familyToken: g.familyToken,
          reminder7Sent: !!g.reminder7Sent,
          reminder2Sent: !!g.reminder2Sent,
          cleanedUp: !!g.cleanedUp,
          expired: isExpired,
          masterUrl: `${siteUrl}/client-gallery?id=${encodeURIComponent(g.id)}&key=${encodeURIComponent(g.masterKey)}`,
          familyUrl: `${siteUrl}/client-gallery?id=${encodeURIComponent(g.id)}&share=${encodeURIComponent(g.familyToken)}`,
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

      const isExpired = (!g.neverExpire && g.expiresAt) ? (Date.now() > new Date(g.expiresAt).getTime()) : false;
      if (isExpired || g.cleanedUp) {
        return res.status(200).json({
          ok: true,
          expired: true,
          role,
          id: g.id,
          coupleName: g.coupleName,
          createdAt: g.createdAt,
          expiresAt: g.expiresAt,
          neverExpire: !!g.neverExpire,
          photos: [],
        });
      }

      const privateSet = new Set(g.privateIds || []);
      const favSet     = new Set(g.favoriteIds || []);
      const allPhotos  = g.photos || [];
      const visiblePhotos = role === 'client'
        ? allPhotos.map(p => ({ ...p, isPrivate: privateSet.has(p.id), isFavorite: favSet.has(p.id) }))
        : allPhotos.filter(p => !privateSet.has(p.id)).map(p => ({
            id: p.id,
            url: p.url,
            name: p.name,
            bytes: p.bytes || 0,
            isPrivate: false,
            isFavorite: favSet.has(p.id),
          }));

      const payload = {
        ok: true,
        expired: false,
        role,
        id: g.id,
        coupleName: g.coupleName,
        eventDate: g.eventDate || '',
        coverUrl: g.coverUrl || (visiblePhotos[0] ? visiblePhotos[0].url : ''),
        createdAt: g.createdAt,
        expiresAt: g.expiresAt,
        neverExpire: !!g.neverExpire,
        totalPhotos: allPhotos.length,
        privateCount: privateSet.size,
        favoriteCount: favSet.size,
        favoritesSubmittedAt: g.favoritesSubmittedAt || null,
        hasDownloadPin: !!g.downloadPin,
        watermarkEnabled: !!g.watermarkEnabled,
        videoUrl: g.videoUrl || '',
        sets: Array.from(new Set(visiblePhotos.map(p => p.setName || 'Highlights'))),
        photos: visiblePhotos,
      };

      if (role === 'client') {
        payload.fullResUrl = g.fullResUrl || '';
        payload.familyShareUrl = g.familyToken
          ? `${siteUrl}/client-gallery?id=${encodeURIComponent(g.id)}&share=${encodeURIComponent(g.familyToken)}`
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

      const familyShareUrl = `${siteUrl}/client-gallery?id=${encodeURIComponent(g.id)}&share=${encodeURIComponent(g.familyToken)}`;
      return res.status(200).json({ ok: true, familyShareUrl, familyToken: g.familyToken });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  }

  // 3. Create a new client gallery & email the client (with 5TB Partition Quota + Anti-Backup Abuse Guardrails)
  if (req.method === 'POST' && action === 'client_create') {
    const { coupleName, clientEmail, clientPhone, eventDate, fullResUrl, videoUrl, photos, validityDays, downloadPin, watermarkEnabled, studioSlug } = req.body || {};
    if (!coupleName || !clientEmail || !Array.isArray(photos) || photos.length === 0) {
      return res.status(400).json({ error: 'Missing coupleName, clientEmail, or photos' });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(clientEmail).trim())) {
      return res.status(400).json({ error: 'A valid client email address is required for gallery delivery.' });
    }
    const MAX_PHOTOS_PER_GALLERY = 1500;
    const MAX_PHOTO_BYTES = 15 * 1024 * 1024; // 15 MB per photo max (blocks personal ZIP/RAW/video dumps)
    if (photos.length > MAX_PHOTOS_PER_GALLERY) {
      return res.status(400).json({ error: `Max ${MAX_PHOTOS_PER_GALLERY} photos allowed per client gallery.` });
    }
    const oversized = photos.find(p => (Number(p.bytes) || 0) > MAX_PHOTO_BYTES);
    if (oversized) {
      return res.status(400).json({ error: `File "${oversized.name || 'photo'}" exceeds the 15 MB per-photo delivery limit.` });
    }

    try {
      const cleanStudio = (studioSlug || 'nizar-studio').trim().toLowerCase();
      const newBytes = photos.reduce((s, p) => s + (Number(p.bytes) || 0), 0);

      // Check & update tenant partition quota if tenant exists
      const rawTenant = await redis(url, token, 'GET', `tenant:${cleanStudio}`);
      let tenantObj = rawTenant ? JSON.parse(rawTenant) : null;
      if (tenantObj && (tenantObj.storageUsedBytes + newBytes > tenantObj.storageLimitBytes)) {
        return res.status(403).json({
          error: `Storage partition limit reached for "${cleanStudio}". Please upgrade your storage partition in SaaS Manager.`
        });
      }

      const id = 'GAL-' + genToken(6).toUpperCase();
      const masterKey = genToken(14);
      const familyToken = genToken(14);
      const isNever = String(validityDays) === '0' || req.body?.neverExpire === true;
      if (isNever && tenantObj && tenantObj.plan === 'free') {
        return res.status(403).json({ error: 'Permanent (Never Expire) galleries require a Pro, Master, or Agency plan.' });
      }
      const days = isNever ? 0 : Math.max(1, Math.min(365, parseInt(validityDays, 10) || 30));
      const now = new Date();
      const expiresAt = isNever ? null : new Date(now.getTime() + days * 86400000);

      const cleanPhotos = photos.map((p, idx) => ({
        id: p.id || `ph_${idx + 1}_${genToken(4)}`,
        url: p.url,
        publicId: p.publicId || '',
        bytes: Number(p.bytes) || 0,
        name: p.name || `Photo_${String(idx + 1).padStart(3, '0')}.jpg`,
        setName: (p.setName || 'Highlights').trim() || 'Highlights',
      }));

      const galleryObj = {
        id,
        studioSlug: cleanStudio,
        coupleName: coupleName.trim(),
        clientEmail: clientEmail.trim(),
        clientPhone: (clientPhone || '').trim(),
        eventDate: (eventDate || '').trim(),
        fullResUrl: (fullResUrl || '').trim(),
        videoUrl: (videoUrl || '').trim(),
        downloadPin: (downloadPin || '').trim(),
        watermarkEnabled: !!watermarkEnabled,
        photos: cleanPhotos,
        privateIds: [],
        favoriteIds: [],
        masterKey,
        familyToken,
        createdAt: now.toISOString(),
        expiresAt: expiresAt ? expiresAt.toISOString() : null,
        neverExpire: isNever,
        reminder7Sent: false,
        reminder2Sent: false,
        cleanedUp: false,
      };

      await redis(url, token, 'SET', `client-gallery:${id}`, JSON.stringify(galleryObj));
      await redis(url, token, 'SADD', 'client-gallery-ids', id);
      if (tenantObj) {
        tenantObj.storageUsedBytes = (Number(tenantObj.storageUsedBytes) || 0) + newBytes;
        await redis(url, token, 'SET', `tenant:${cleanStudio}`, JSON.stringify(tenantObj));
      }

      const masterUrl = `${siteUrl}/client-gallery?id=${encodeURIComponent(id)}&key=${encodeURIComponent(masterKey)}`;
      const familyUrl = `${siteUrl}/client-gallery?id=${encodeURIComponent(id)}&share=${encodeURIComponent(familyToken)}`;
      const expFormatted = expiresAt
        ? expiresAt.toLocaleDateString('en-MY', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })
        : 'Permanent (No Expiry)';
      const emailSub = `📸 Your Wedding Photos Are Ready! — ${galleryObj.coupleName} (${id})`;
      const emailBody =
        `Assalamualaikum & Congratulations ${galleryObj.coupleName}!\n\n` +
        `Your private wedding gallery (${cleanPhotos.length} photos) from Nizar Naseer Studio is now ready to view and download.\n\n` +
        `👉 Open Your Private Gallery:\n${masterUrl}\n\n` +
        (isNever
          ? `♾️ Access Window: Permanent (No Expiry)\n\n`
          : `⏳ IMPORTANT — ${days}-Day Access Window:\nYour gallery link will remain active until ${expFormatted} (you will see a live countdown on the page, and we will send email reminders 7 days and 2 days before expiry).\n\n`) +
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

  // 4b. Client or Family toggles Favorite (❤️ Album Selection)
  if (req.method === 'POST' && action === 'client_favorites') {
    const { id, key, share, photoIds, makeFavorite } = req.body || {};
    if (!id || (!key && !share)) return res.status(400).json({ error: 'Missing id or access token' });

    try {
      const raw = await redis(url, token, 'GET', `client-gallery:${id.toUpperCase()}`);
      if (!raw) return res.status(404).json({ error: 'Gallery not found' });
      const g = JSON.parse(raw);

      if (key !== g.masterKey && share !== g.familyToken) {
        return res.status(403).json({ error: 'Unauthorized gallery access' });
      }
      if (Date.now() > new Date(g.expiresAt).getTime()) return res.status(410).json({ error: 'Gallery has expired' });

      const validIds = new Set((g.photos || []).map(p => p.id));
      const nextFavs = new Set(g.favoriteIds || []);
      if (Array.isArray(photoIds)) {
        for (const pid of photoIds) {
          if (!validIds.has(pid)) continue;
          if (makeFavorite) nextFavs.add(pid);
          else nextFavs.delete(pid);
        }
      }
      g.favoriteIds = Array.from(nextFavs);
      await redis(url, token, 'SET', `client-gallery:${g.id}`, JSON.stringify(g));
      return res.status(200).json({ ok: true, favoriteIds: g.favoriteIds });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  }

  // 4c. Client submits Favorites list to Studio for Album / Print
  if (req.method === 'POST' && action === 'client_submit_favorites') {
    const { id, key } = req.body || {};
    if (!id || !key) return res.status(400).json({ error: 'Missing id or key' });
    try {
      const raw = await redis(url, token, 'GET', `client-gallery:${id.toUpperCase()}`);
      if (!raw) return res.status(404).json({ error: 'Gallery not found' });
      const g = JSON.parse(raw);
      if (key !== g.masterKey) return res.status(403).json({ error: 'Unauthorized' });

      const favSet = new Set(g.favoriteIds || []);
      const favNames = (g.photos || []).filter(p => favSet.has(p.id)).map(p => p.name);
      g.favoritesSubmittedAt = new Date().toISOString();
      await redis(url, token, 'SET', `client-gallery:${g.id}`, JSON.stringify(g));

      await sendEmail(
        photographerEmail,
        `❤️ Album Favorites Submitted: ${g.coupleName} (${favNames.length} photos)`,
        `${g.coupleName} (${g.clientEmail}) submitted ${favNames.length} favorite photo(s) for their album:\n\n` + favNames.join('\n')
      );

      return res.status(200).json({ ok: true, count: favNames.length, favoritesSubmittedAt: g.favoritesSubmittedAt });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  }

  // 4d. Verify 4-digit Download PIN
  if (req.method === 'POST' && action === 'client_verify_pin') {
    const { id, pin } = req.body || {};
    if (!id) return res.status(400).json({ error: 'Missing id' });
    try {
      const raw = await redis(url, token, 'GET', `client-gallery:${id.toUpperCase()}`);
      if (!raw) return res.status(404).json({ error: 'Gallery not found' });
      const g = JSON.parse(raw);
      if (!g.downloadPin || String(pin || '').trim() === String(g.downloadPin).trim()) {
        return res.status(200).json({ ok: true });
      }
      return res.status(403).json({ error: 'Incorrect 4-digit Download PIN.' });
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

  // 6b. Old-Gallery Cleanup (90+ days old or expired) to free up photographer quota
  if (req.method === 'POST' && action === 'client_cleanup_old') {
    const studioFilter = (req.query?.studio || req.body?.studioSlug || '').trim().toLowerCase();
    const minAgeDays = Math.max(1, parseInt(req.body?.days, 10) || 90);
    const cutoffMs = Date.now() - minAgeDays * 86400000;
    try {
      const ids = (await redis(url, token, 'SMEMBERS', 'client-gallery-ids')) || [];
      let cleanedGalleries = 0;
      let freedBytes = 0;
      for (const gid of ids) {
        const raw = await redis(url, token, 'GET', `client-gallery:${gid}`);
        if (!raw) continue;
        const g = JSON.parse(raw);
        const gStudio = (g.studioSlug || 'nizar-studio').toLowerCase();
        if (studioFilter && gStudio !== studioFilter) continue;
        const createdMs = new Date(g.createdAt).getTime();
        const isExpired = (!g.neverExpire && g.expiresAt) ? (Date.now() > new Date(g.expiresAt).getTime()) : false;
        if (isExpired || createdMs <= cutoffMs) {
          const gBytes = (g.photos || []).reduce((s, p) => s + (Number(p.bytes) || 0), 0);
          const publicIds = (g.photos || []).map(p => p.publicId).filter(Boolean);
          await deleteCloudinaryIds(publicIds);
          await redis(url, token, 'DEL', `client-gallery:${gid}`);
          await redis(url, token, 'SREM', 'client-gallery-ids', gid);
          freedBytes += gBytes;
          cleanedGalleries++;

          const tRaw = await redis(url, token, 'GET', `tenant:${gStudio}`);
          if (tRaw) {
            const t = JSON.parse(tRaw);
            t.storageUsedBytes = Math.max(0, (Number(t.storageUsedBytes) || 0) - gBytes);
            await redis(url, token, 'SET', `tenant:${gStudio}`, JSON.stringify(t));
          }
        }
      }
      return res.status(200).json({ ok: true, cleanedGalleries, freedBytes });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  }

  // 8. Automated Google Review Booster (triggered once when couple downloads .zip gallery)
  if (req.method === 'POST' && action === 'review_booster') {
    const { galleryId } = req.body || {};
    if (!galleryId) return res.status(400).json({ error: 'Missing galleryId' });
    try {
      const raw = await redis(url, token, 'GET', `client-gallery:${galleryId}`);
      if (!raw) return res.status(404).json({ error: 'Gallery not found' });
      const g = JSON.parse(raw);
      const slug = (g.studioSlug || 'nizar-studio').toLowerCase();

      // Increment galleryDownloads analytics
      try {
        const aRaw = await redis(url, token, 'GET', `analytics:${slug}`);
        const stats = aRaw ? JSON.parse(aRaw) : { pageViews: 0, packageClicks: 0, galleryDownloads: 0 };
        stats.galleryDownloads = (stats.galleryDownloads || 0) + 1;
        await redis(url, token, 'SET', `analytics:${slug}`, JSON.stringify(stats));
      } catch (_) {}

      if (g.reviewBoosterSent) {
        return res.status(200).json({ ok: true, alreadySent: true });
      }
      g.reviewBoosterSent = true;
      g.reviewBoosterAt = new Date().toISOString();
      await redis(url, token, 'SET', `client-gallery:${g.id}`, JSON.stringify(g));

      let studioName = 'Nizar Naseer Studio';
      let googleReviewUrl = '';
      const cfgRaw = await redis(url, token, 'GET', `site_customizer:${slug}`);
      if (cfgRaw) {
        const cfg = JSON.parse(cfgRaw);
        if (cfg.studioName) studioName = cfg.studioName;
        if (cfg.googleReviewUrl) googleReviewUrl = cfg.googleReviewUrl;
      }

      const siteReviewUrl = `${siteUrl}/review?studio=${encodeURIComponent(slug)}`;
      const msg = [
        `Dear ${g.coupleName},`,
        ``,
        `We hope you are enjoying your wedding gallery! Thank you for trusting ${studioName} with your special day.`,
        ``,
        `If you loved your photos, we would be truly grateful if you could take 30 seconds to leave us a 5-star review:`,
        googleReviewUrl ? `• Google Maps Review: ${googleReviewUrl}` : '',
        `• Studio Website Review: ${siteReviewUrl}`,
        ``,
        `Warm regards,`,
        `${studioName}`,
      ].filter(Boolean).join('\n');

      if (g.clientEmail) {
        await sendEmail(g.clientEmail, `Thank You from ${studioName} — Share Your 5-Star Review`, msg);
      }

      // Send WhatsApp review booster via Fonnte (or OpenWA fallback)
      try {
        const fnRaw = await redis(url, token, 'GET', 'platform:fonnte');
        const fn = fnRaw ? JSON.parse(fnRaw) : {};
        const waRaw = await redis(url, token, 'GET', 'whatsapp_settings');
        const wa = waRaw ? JSON.parse(waRaw) : {};
        const fToken = wa.fonnteToken || process.env.FONNTE_TOKEN || fn.token || '';
        if (g.clientPhone) {
          let digits = String(g.clientPhone).replace(/[^0-9]/g, '');
          if (digits.startsWith('0')) digits = '60' + digits.slice(1);
          if (fToken) {
            await fetch('https://api.fonnte.com/send', {
              method: 'POST',
              headers: { Authorization: fToken, 'Content-Type': 'application/json' },
              body: JSON.stringify({ target: digits, message: msg, countryCode: '60' })
            }).catch(() => {});
          } else if (wa.openwaUrl && wa.openwaKey) {
            await fetch(`${wa.openwaUrl.replace(/\/$/, '')}/api/sessions/${wa.openwaSession || 'default'}/messages/send-text`, {
              method: 'POST',
              headers: { 'X-API-Key': wa.openwaKey, 'Content-Type': 'application/json' },
              body: JSON.stringify({ chatId: `${digits}@c.us`, text: msg })
            }).catch(() => {});
          }
        }
      } catch (_) {}

      return res.status(200).json({ ok: true, sent: true });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  }

  // 9. Adobe Lightroom Classic Plugin Exporter (?action=lightroom_plugin&studio=<slug>)
  if (req.method === 'GET' && action === 'lightroom_plugin') {
    const slug = String(req.query?.studio || 'nizar-studio').toLowerCase().replace(/[^a-z0-9-]/g, '') || 'nizar-studio';
    const crc32 = (buf) => {
      let c = 0xFFFFFFFF;
      for (let i = 0; i < buf.length; i++) {
        c ^= buf[i];
        for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (c & 1 ? 0xEDB88320 : 0);
      }
      return (c ^ 0xFFFFFFFF) >>> 0;
    };
    const buildZip = (files) => {
      const localParts = [], centralParts = [];
      let offset = 0;
      for (const { name, content } of files) {
        const nameBuf = Buffer.from(name, 'utf8');
        const dataBuf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
        const crc = crc32(dataBuf);
        const local = Buffer.alloc(30 + nameBuf.length);
        local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt32LE(crc, 14);
        local.writeUInt32LE(dataBuf.length, 18); local.writeUInt32LE(dataBuf.length, 22); local.writeUInt16LE(nameBuf.length, 26);
        nameBuf.copy(local, 30);
        const central = Buffer.alloc(46 + nameBuf.length);
        central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6); central.writeUInt32LE(crc, 16);
        central.writeUInt32LE(dataBuf.length, 20); central.writeUInt32LE(dataBuf.length, 24); central.writeUInt16LE(nameBuf.length, 28);
        central.writeUInt32LE(offset, 42); nameBuf.copy(central, 46);
        localParts.push(local, dataBuf); centralParts.push(central); offset += local.length + dataBuf.length;
      }
      const centralBuf = Buffer.concat(centralParts);
      const eocd = Buffer.alloc(22);
      eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(files.length, 8); eocd.writeUInt16LE(files.length, 10);
      eocd.writeUInt32LE(centralBuf.length, 12); eocd.writeUInt32LE(offset, 16);
      return Buffer.concat([...localParts, centralBuf, eocd]);
    };
    const infoLua = `return {\n  LrSdkVersion = 10.0,\n  LrSdkMinimumVersion = 6.0,\n  LrToolkitIdentifier = 'us.weddingclicks.lightroom.${slug}',\n  LrPluginName = 'WeddingClicks (${slug})',\n  LrExportServiceProvider = { title = 'WeddingClicks Gallery Export', file = 'WeddingClicksExportServiceProvider.lua' },\n  VERSION = { major = 1, minor = 0, revision = 0 },\n}\n`;
    const providerLua = `local LrHttp = import 'LrHttp'\nlocal LrPathUtils = import 'LrPathUtils'\nlocal LrFileUtils = import 'LrFileUtils'\nlocal LrStringUtils = import 'LrStringUtils'\nlocal LrView = import 'LrView'\nlocal exportServiceProvider = {}\nexportServiceProvider.exportPresetFields = { { key = 'gallerySet', default = 'Highlights' } }\nfunction exportServiceProvider.sectionsForTopOfDialog(f, propertyTable)\n  return { { title = 'WeddingClicks Studio Export (${slug})', f:row { f:static_text { title = 'Photo Set / Folder:' }, f:edit_field { value = LrView.bind 'gallerySet', width_in_chars = 24 } } } }\nend\nfunction exportServiceProvider.processRenderedPhotos(functionContext, exportContext)\n  local exportSession = exportContext.exportSession\n  local propertyTable = exportContext.propertyTable\n  local endpoint = '${siteUrl}/api/gallery?action=storage_upload'\n  for _, rendition in exportSession:renditions() do\n    local success, pathOrMessage = rendition:waitForRender()\n    if success then\n      local fileData = LrFileUtils.readFile(pathOrMessage)\n      local b64 = LrStringUtils.encodeBase64(fileData)\n      local filename = LrPathUtils.leafName(pathOrMessage)\n      local payload = string.format('{"studioSlug":"${slug}","folderLabel":"%s","filename":"%s","mimeType":"image/jpeg","base64Data":"data:image/jpeg;base64,%s"}', propertyTable.gallerySet or 'Highlights', filename, b64)\n      LrHttp.post(endpoint, payload, { { field = 'Content-Type', value = 'application/json' } })\n    end\n  end\nend\nreturn exportServiceProvider\n`;
    const readmeTxt = `WeddingClicks Adobe Lightroom Classic Plugin (${slug})\n1. Unzip to get WeddingClicks.lrplugin.\n2. Open Lightroom Classic -> File -> Plug-in Manager -> Add -> select WeddingClicks.lrplugin.\n`;
    const zipBuf = buildZip([
      { name: 'WeddingClicks.lrplugin/Info.lua', content: infoLua },
      { name: 'WeddingClicks.lrplugin/WeddingClicksExportServiceProvider.lua', content: providerLua },
      { name: 'WeddingClicks.lrplugin/README.txt', content: readmeTxt },
    ]);
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="WeddingClicks-${slug}.lrplugin.zip"`);
    res.statusCode = 200;
    return res.end(zipBuf);
  }

  // 10. Visual Builder / Logo / BG Direct Image Upload (?action=upload_asset)
  if (req.method === 'POST' && action === 'upload_asset') {
    const { dataUrl, fileName, slug = 'nizar-studio', folder = 'assets' } = req.body || {};
    if (!dataUrl || typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/')) {
      return res.status(400).json({ error: 'Invalid image dataUrl' });
    }
    const m = dataUrl.match(/^data:image\/([a-zA-Z0-9+.-]+);base64,(.+)$/);
    if (!m) return res.status(400).json({ error: 'Malformed base64 image' });
    const ext = m[1].toLowerCase().replace('jpeg', 'jpg').replace('svg+xml', 'svg');
    const buf = Buffer.from(m[2], 'base64');
    if (buf.length > 10 * 1024 * 1024) return res.status(400).json({ error: 'Image must be under 10 MB' });
    const safeSlug = String(slug).toLowerCase().replace(/[^a-z0-9-]/g, '') || 'studio';
    const safeFolder = String(folder).toLowerCase().replace(/[^a-z0-9-_]/g, '') || 'assets';
    const outName = `${String(fileName || 'image').replace(/[^a-zA-Z0-9._-]/g, '_').replace(/\.[^.]+$/, '')}_${genToken(4)}.${ext}`;

    if (process.env.CLOUDINARY_CLOUD_NAME && process.env.CLOUDINARY_UPLOAD_PRESET) {
      try {
        const form = new URLSearchParams();
        form.append('file', dataUrl);
        form.append('upload_preset', process.env.CLOUDINARY_UPLOAD_PRESET);
        form.append('folder', `weddingclicks/${safeSlug}/${safeFolder}`);
        const clRes = await fetch(`https://api.cloudinary.com/v1_1/${process.env.CLOUDINARY_CLOUD_NAME}/image/upload`, { method: 'POST', body: form });
        if (clRes.ok) {
          const clData = await clRes.json();
          if (clData.secure_url) return res.status(200).json({ ok: true, url: clData.secure_url, driver: 'cloudinary', bytes: buf.length });
        }
      } catch (_) {}
    }
    if (isDriveConfigured()) {
      try {
        const accessToken = await getDriveAccessToken();
        const rootId = process.env.GOOGLE_DRIVE_ROOT_FOLDER_ID || await ensureDriveFolder(accessToken, 'WeddingClicks_5TB', null);
        const studioFolderId = await ensureDriveFolder(accessToken, safeSlug, rootId);
        const assetFolderId = await ensureDriveFolder(accessToken, safeFolder, studioFolderId);
        const boundary = 'wc_' + genToken(12);
        const metadata = JSON.stringify({ name: outName, parents: [assetFolderId] });
        const upRes = await fetch('https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id,size', {
          method: 'POST',
          headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': `multipart/related; boundary=${boundary}` },
          body: Buffer.concat([
            Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n`),
            Buffer.from(`--${boundary}\r\nContent-Type: image/${ext === 'jpg' ? 'jpeg' : ext}\r\nContent-Transfer-Encoding: base64\r\n\r\n`),
            Buffer.from(m[2]),
            Buffer.from(`\r\n--${boundary}--`),
          ])
        });
        const upJson = await upRes.json();
        if (upRes.ok && upJson.id) {
          return res.status(200).json({ ok: true, url: `${siteUrl}/api/gallery?action=drive_file&id=${encodeURIComponent(upJson.id)}`, driver: 'gdrive', bytes: buf.length });
        }
      } catch (_) {}
    }
    const fs = require('fs');
    const path = require('path');
    const rootDir = path.join(__dirname, '..', 'uploads', 'studios', safeSlug, safeFolder);
    fs.mkdirSync(rootDir, { recursive: true });
    fs.writeFileSync(path.join(rootDir, outName), buf);
    return res.status(200).json({ ok: true, url: `/uploads/studios/${safeSlug}/${safeFolder}/${outName}`, driver: 'local', bytes: buf.length });
  }

  /* ════════════════════════════════════════════════════════════════════════
     PRINT STORE & LAB FULFILLMENT ENDPOINTS (?action=print_order_*)
     ════════════════════════════════════════════════════════════════════════ */
  if (req.method === 'POST' && action === 'print_order_create') {
    const { galleryId, studioSlug, photoId, photoUrl, photoName, product, price, qty, buyerName, buyerEmail, buyerPhone, address } = req.body || {};
    if (!photoUrl || !product || !buyerName || !buyerEmail || !address) {
      return res.status(400).json({ error: 'Missing required print order fields' });
    }
    try {
      const orderId = 'ORD-' + genToken(6).toUpperCase();
      const quantity = Math.max(1, parseInt(qty, 10) || 1);
      const total = Number(price || 0) * quantity;
      const order = {
        orderId,
        galleryId: galleryId || '',
        studioSlug: (studioSlug || 'nizar-studio').toLowerCase(),
        photoId: photoId || '',
        photoUrl,
        photoName: photoName || 'Print.jpg',
        product,
        unitPrice: Number(price || 0),
        qty: quantity,
        total,
        buyerName: buyerName.trim(),
        buyerEmail: buyerEmail.trim(),
        buyerPhone: (buyerPhone || '').trim(),
        address: address.trim(),
        status: 'sent_to_lab',
        createdAt: new Date().toISOString(),
      };
      await redis(url, token, 'SET', `print-order:${orderId}`, JSON.stringify(order));
      await redis(url, token, 'SADD', 'print-order-ids', orderId);

      // Email Studio & Lab Fulfillment notification
      const labMsg =
        `🛒 NEW PRINT LAB ORDER: ${orderId}\n` +
        `Product: ${order.product} x${order.qty} (Total: RM ${order.total.toLocaleString()})\n` +
        `File URL: ${order.photoUrl}\n` +
        `Buyer: ${order.buyerName} (${order.buyerEmail} / ${order.buyerPhone})\n` +
        `Ship To: ${order.address}`;
      await sendEmail(photographerEmail, `🛒 Print Lab Order ${orderId} — ${order.product}`, labMsg);
      await sendEmail(order.buyerEmail, `🧾 Print Order Confirmed (${orderId}) — Nizar Naseer Studio`, `Thank you ${order.buyerName}!\n\nYour print order has been sent to our fulfillment lab.\n\n` + labMsg);

      return res.status(200).json({ ok: true, order });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  }

  if (req.method === 'GET' && action === 'print_order_list') {
    const studioFilter = (req.query?.studio || '').trim().toLowerCase();
    try {
      const ids = (await redis(url, token, 'SMEMBERS', 'print-order-ids')) || [];
      const orders = [];
      for (const oid of ids) {
        const raw = await redis(url, token, 'GET', `print-order:${oid}`);
        if (!raw) continue;
        const o = JSON.parse(raw);
        if (studioFilter && (o.studioSlug || 'nizar-studio') !== studioFilter) continue;
        orders.push(o);
      }
      orders.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
      return res.status(200).json({ ok: true, orders });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  }

  if (req.method === 'POST' && action === 'print_order_status') {
    const { orderId, status } = req.body || {};
    if (!orderId || !status) return res.status(400).json({ error: 'Missing orderId or status' });
    try {
      const raw = await redis(url, token, 'GET', `print-order:${orderId.toUpperCase()}`);
      if (!raw) return res.status(404).json({ error: 'Order not found' });
      const o = JSON.parse(raw);
      o.status = status;
      await redis(url, token, 'SET', `print-order:${o.orderId}`, JSON.stringify(o));
      return res.status(200).json({ ok: true, order: o });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  }

  /* ════════════════════════════════════════════════════════════════════════
     EXISTING PORTFOLIO GALLERY & BANNER CONFIG ENDPOINTS (Tenant-Scoped)
     ════════════════════════════════════════════════════════════════════════ */
  const portStudio = (req.query?.studio || req.body?.studio || '').trim().toLowerCase();
  const galleryKey = (portStudio && portStudio !== 'nizar-studio') ? `tenant_data:${portStudio}:gallery` : 'gallery';
  const bannerKey  = (portStudio && portStudio !== 'nizar-studio') ? `tenant_data:${portStudio}:banner_config` : 'banner_config';

  // GET — load gallery OR banner config
  if (req.method === 'GET') {
    try {
      if (action === 'banner-config') {
        const cfg = await redis(url, token, 'GET', bannerKey);
        return res.status(200).json(cfg ? JSON.parse(cfg) : { studioVisible: true });
      }
      const result = await redis(url, token, 'GET', galleryKey);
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
      await redis(url, token, 'SET', bannerKey, JSON.stringify({ studioVisible }));
      return res.status(200).json({ ok: true });
    }
    if (!albums) return res.status(400).json({ error: 'Missing albums' });
    try {
      const result = await redis(url, token, 'SET', galleryKey, JSON.stringify({ albums }));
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
