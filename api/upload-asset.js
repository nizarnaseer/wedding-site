// api/upload-asset.js — Direct image upload for Visual Builder, Studio Logo, and SEO OG Image
// Supports: (1) Google Drive / Backblaze B2 when configured, (2) Cloudinary, (3) Local disk fallback (/uploads/studios/<slug>/)

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method Not Allowed' });

  try {
    const { dataUrl, fileName, slug = 'nizar-studio', folder = 'assets' } = req.body || {};
    if (!dataUrl || typeof dataUrl !== 'string' || !dataUrl.startsWith('data:image/')) {
      return res.status(400).json({ error: 'Invalid image dataUrl' });
    }

    const m = dataUrl.match(/^data:image\/([a-zA-Z0-9+.-]+);base64,(.+)$/);
    if (!m) return res.status(400).json({ error: 'Malformed base64 image' });

    const ext = m[1].toLowerCase().replace('jpeg', 'jpg').replace('svg+xml', 'svg');
    const buf = Buffer.from(m[2], 'base64');
    if (buf.length > 10 * 1024 * 1024) {
      return res.status(400).json({ error: 'Image must be under 10 MB' });
    }

    const safeSlug = String(slug).toLowerCase().replace(/[^a-z0-9-]/g, '') || 'studio';
    const safeFolder = String(folder).toLowerCase().replace(/[^a-z0-9-_]/g, '') || 'assets';
    const id = crypto.randomBytes(6).toString('hex');
    const cleanBase = String(fileName || 'image').replace(/[^a-zA-Z0-9._-]/g, '_').replace(/\.[^.]+$/, '');
    const outName = `${cleanBase}_${id}.${ext}`;

    // 1. Try Cloudinary if configured
    if (process.env.CLOUDINARY_CLOUD_NAME && process.env.CLOUDINARY_UPLOAD_PRESET) {
      try {
        const form = new URLSearchParams();
        form.append('file', dataUrl);
        form.append('upload_preset', process.env.CLOUDINARY_UPLOAD_PRESET);
        form.append('folder', `weddingclicks/${safeSlug}/${safeFolder}`);
        const clRes = await fetch(`https://api.cloudinary.com/v1_1/${process.env.CLOUDINARY_CLOUD_NAME}/image/upload`, {
          method: 'POST',
          body: form
        });
        if (clRes.ok) {
          const clData = await clRes.json();
          if (clData.secure_url) {
            return res.status(200).json({ ok: true, url: clData.secure_url, driver: 'cloudinary', bytes: buf.length });
          }
        }
      } catch (_) {}
    }

    // 2. Local storage fallback (works 100% locally in /uploads/studios/<slug>/)
    const rootDir = path.join(__dirname, '..', 'uploads', 'studios', safeSlug, safeFolder);
    fs.mkdirSync(rootDir, { recursive: true });
    const outPath = path.join(rootDir, outName);
    fs.writeFileSync(outPath, buf);

    const publicUrl = `/uploads/studios/${safeSlug}/${safeFolder}/${outName}`;
    return res.status(200).json({ ok: true, url: publicUrl, driver: 'local', bytes: buf.length });
  } catch (err) {
    return res.status(500).json({ error: err.message || 'Upload failed' });
  }
};
