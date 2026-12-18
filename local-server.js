// local-server.js — Zero-dependency local development server for Nizar Naseer Studio (Pixieset-style Suite)
// Runs on http://localhost:3000 without deploying to Vercel.

const http = require('http');
const fs   = require('fs');
const path = require('path');
const url  = require('url');

const PORT = process.env.PORT || 3000;
const ROOT = __dirname;
const DB_FILE = path.join(ROOT, '.local-db.json');

// Load .env.local or .env if present
for (const envName of ['.env.local', '.env']) {
  const envPath = path.join(ROOT, envName);
  if (fs.existsSync(envPath)) {
    const lines = fs.readFileSync(envPath, 'utf8').split('\n');
    for (const line of lines) {
      const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*)\s*$/);
      if (m && !process.env[m[1]]) {
        process.env[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
      }
    }
  }
}

// Local JSON-backed Redis shim if Upstash credentials aren't configured locally
let localStore = { kv: {}, sets: {} };
if (fs.existsSync(DB_FILE)) {
  try {
    localStore = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
  } catch (e) {}
} else {
  // Seed demo data so local Pixieset preview works out of the box
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 30 * 86400000).toISOString();
  const demoGallery = {
    id: 'GAL-DEMO01',
    coupleName: 'Afiq & Dania (Demo)',
    clientEmail: 'demo@weddingclicks.us',
    clientPhone: '01118736810',
    eventDate: 'Saturday, 12 December 2026',
    fullResUrl: 'https://drive.google.com',
    coverUrl: 'https://images.unsplash.com/photo-1519741497674-611481863552?w=1600&q=85',
    photos: [
      { id: 'ph_1', url: 'https://images.unsplash.com/photo-1519741497674-611481863552?w=1400&q=85', bytes: 420000, name: 'Afiq_Dania_001.jpg' },
      { id: 'ph_2', url: 'https://images.unsplash.com/photo-1511285560929-80b456fea0bc?w=1400&q=85', bytes: 380000, name: 'Afiq_Dania_002.jpg' },
      { id: 'ph_3', url: 'https://images.unsplash.com/photo-1522673607200-164d1b6ce486?w=1400&q=85', bytes: 410000, name: 'Afiq_Dania_003.jpg' },
      { id: 'ph_4', url: 'https://images.unsplash.com/photo-1537633552985-df8429e8048b?w=1400&q=85', bytes: 395000, name: 'Afiq_Dania_004.jpg' },
      { id: 'ph_5', url: 'https://images.unsplash.com/photo-1520854221256-17451cc331bf?w=1400&q=85', bytes: 430000, name: 'Afiq_Dania_005.jpg' },
      { id: 'ph_6', url: 'https://images.unsplash.com/photo-1465495976277-4387d4b0b4c6?w=1400&q=85', bytes: 405000, name: 'Afiq_Dania_006.jpg' },
    ],
    privateIds: ['ph_5'],
    favoriteIds: ['ph_1', 'ph_3'],
    masterKey: 'demo123456',
    familyToken: 'family123456',
    createdAt: now.toISOString(),
    expiresAt,
    reminder7Sent: false,
    reminder2Sent: false,
    cleanedUp: false,
  };
  const demoBooking = {
    bookingId: 'BK-DEMO01',
    clientName: 'Afiq & Dania',
    couple: 'Afiq & Dania',
    clientEmail: 'demo@weddingclicks.us',
    clientPhone: '01118736810',
    packageName: 'Nikah & Sanding Photography',
    eventDate: 'Saturday, 12 December 2026',
    location: 'Dewan Perdana, Kuala Lumpur',
    totalAmount: 1600,
    depositAmount: 200,
    balance: 1400,
    paymentStatus: 'deposit_paid',
    createdAt: now.toISOString(),
  };
  localStore.kv['client-gallery:GAL-DEMO01'] = JSON.stringify(demoGallery);
  localStore.sets['client-gallery-ids'] = ['GAL-DEMO01'];
  localStore.kv['booking:bk-demo01'] = JSON.stringify(demoBooking);
  localStore.sets['booking-ids'] = ['bk-demo01'];
  fs.writeFileSync(DB_FILE, JSON.stringify(localStore, null, 2));
}

function saveLocalDb() {
  fs.writeFileSync(DB_FILE, JSON.stringify(localStore, null, 2));
}

if (!process.env.UPSTASH_REDIS_REST_URL) {
  process.env.UPSTASH_REDIS_REST_URL = `http://127.0.0.1:${PORT}/_local_redis`;
  process.env.UPSTASH_REDIS_REST_TOKEN = 'local-dev-token';
}
if (!process.env.SITE_URL) {
  process.env.SITE_URL = `http://localhost:${PORT}`;
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js':   'application/javascript; charset=utf-8',
  '.css':  'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png':  'image/png',
  '.jpg':  'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg':  'image/svg+xml',
  '.ico':  'image/x-icon',
  '.webmanifest': 'application/manifest+json',
  '.xml':  'application/xml',
  '.txt':  'text/plain; charset=utf-8',
};

function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', chunk => { data += chunk; });
    req.on('end', () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch (e) {
        resolve(data);
      }
    });
  });
}

function handleLocalRedis(args) {
  const [cmd, key, val] = args;
  const c = String(cmd || '').toUpperCase();
  if (c === 'GET') return localStore.kv[key] ?? null;
  if (c === 'SET') { localStore.kv[key] = String(val); saveLocalDb(); return 'OK'; }
  if (c === 'DEL') { delete localStore.kv[key]; saveLocalDb(); return 1; }
  if (c === 'SADD') {
    if (!localStore.sets[key]) localStore.sets[key] = [];
    if (!localStore.sets[key].includes(val)) localStore.sets[key].push(val);
    saveLocalDb();
    return 1;
  }
  if (c === 'SREM') {
    if (localStore.sets[key]) localStore.sets[key] = localStore.sets[key].filter(x => x !== val);
    saveLocalDb();
    return 1;
  }
  if (c === 'SMEMBERS') return localStore.sets[key] || [];
  return null;
}

const server = http.createServer(async (req, res) => {
  const parsed = url.parse(req.url, true);
  const pathname = parsed.pathname || '/';

  // 1. Local Redis REST shim
  if (pathname === '/_local_redis' && req.method === 'POST') {
    const args = await readBody(req);
    const result = handleLocalRedis(Array.isArray(args) ? args : []);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ result }));
    return;
  }

  // 2. Serverless API routing (/api/*)
  if (pathname.startsWith('/api/')) {
    const fnName = pathname.replace(/^\/api\//, '').replace(/\.js$/, '');
    const fnPath = path.join(ROOT, 'api', `${fnName}.js`);
    if (!fs.existsSync(fnPath)) {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: `API route /api/${fnName} not found` }));
      return;
    }

    req.query = parsed.query || {};
    req.body  = (req.method === 'POST' || req.method === 'PUT' || req.method === 'DELETE')
      ? await readBody(req)
      : {};

    // Wrap res with Vercel-compatible helpers
    res.status = (code) => {
      res.statusCode = code;
      return res;
    };
    res.json = (obj) => {
      if (!res.headersSent) res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(obj));
      return res;
    };

    try {
      delete require.cache[require.resolve(fnPath)];
      const handler = require(fnPath);
      await handler(req, res);
    } catch (err) {
      console.error(`API error (${pathname}):`, err);
      if (!res.headersSent) res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: err.message }));
    }
    return;
  }

  // 2b. Dynamic per-domain /sitemap.xml
  if (pathname === '/sitemap.xml') {
    const rawHost = (req.headers.host || 'localhost:3000').toLowerCase().trim();
    const proto = rawHost.includes('localhost') ? 'http' : 'https';
    const base = `${proto}://${rawHost}`;
    res.writeHead(200, { 'Content-Type': 'application/xml; charset=utf-8' });
    res.end(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n  <url><loc>${base}/</loc><changefreq>weekly</changefreq><priority>1.0</priority></url>\n  <url><loc>${base}/portal.html</loc><changefreq>monthly</changefreq><priority>0.6</priority></url>\n</urlset>`);
    return;
  }

  // 3. Static file serving (Platform root -> saas.html, Studio subdomain/custom domain/?studio= -> index.html)
  const rawHost = (req.headers.host || '').split(':')[0].toLowerCase().trim();
  const hasStudioQuery = !!(parsed.query && parsed.query.studio);
  const isSubdomain = (rawHost.endsWith('.localhost') && rawHost.split('.').length === 2) ||
                      (rawHost.split('.').length >= 3 && !rawHost.startsWith('www.') && rawHost !== '127.0.0.1');
  const isCustomDomain = !!(localStore.kv && localStore.kv['domain:' + rawHost]);
  const isStudioSite = hasStudioQuery || isSubdomain || isCustomDomain;

  let relPath = pathname === '/' ? (isStudioSite ? 'studio-site.html' : 'saas.html') : pathname.replace(/^\/+/, '');
  let filePath = path.join(ROOT, relPath);
  if (!filePath.startsWith(ROOT)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }
  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    // Clean URL fallback (e.g., /portal -> /portal.html)
    if (fs.existsSync(filePath + '.html')) {
      filePath = filePath + '.html';
    } else {
      filePath = path.join(ROOT, '404.html');
      res.statusCode = 404;
    }
  }

  const ext = path.extname(filePath).toLowerCase();
  res.setHeader('Content-Type', MIME_TYPES[ext] || 'application/octet-stream');
  res.setHeader('Cache-Control', 'no-store');

  // Inject per-studio SEO & WhatsApp/OG preview tags when serving studio-site.html
  if (path.basename(filePath) === 'studio-site.html' && isStudioSite) {
    let resolvedSlug = hasStudioQuery ? String(parsed.query.studio).toLowerCase().trim() : null;
    if (!resolvedSlug && isCustomDomain) resolvedSlug = localStore.kv['domain:' + rawHost];
    if (!resolvedSlug && isSubdomain) resolvedSlug = rawHost.split('.')[0];
    if (resolvedSlug && localStore.kv['site_customizer:' + resolvedSlug]) {
      try {
        const cfg = JSON.parse(localStore.kv['site_customizer:' + resolvedSlug]);
        let html = fs.readFileSync(filePath, 'utf8');
        const seoTitle = cfg.seoTitle || (cfg.studioName ? `${cfg.studioName} — Photography & Studio` : '');
        const seoDesc = cfg.seoDesc || cfg.bio || '';
        const ogImg = cfg.ogImage || cfg.heroImage || '';
        if (seoTitle) {
          html = html.replace(/<title>[^<]*<\/title>/i, `<title>${seoTitle}</title>`);
          html = html.replace(/<meta property="og:title" content="[^"]*"/i, `<meta property="og:title" content="${seoTitle.replace(/"/g, '&quot;')}"`);
        }
        if (seoDesc) {
          html = html.replace(/<meta name="description" content="[^"]*"/i, `<meta name="description" content="${seoDesc.replace(/"/g, '&quot;')}"`);
          html = html.replace(/<meta property="og:description" content="[^"]*"/i, `<meta property="og:description" content="${seoDesc.replace(/"/g, '&quot;')}"`);
        }
        if (ogImg) {
          html = html.replace(/<meta property="og:image" content="[^"]*"/i, `<meta property="og:image" content="${ogImg.replace(/"/g, '&quot;')}"`);
          html = html.replace(/<meta name="twitter:image" content="[^"]*"/i, `<meta name="twitter:image" content="${ogImg.replace(/"/g, '&quot;')}"`);
        }
        let fav = cfg.faviconUrl || cfg.logoUrl || '';
        if (!fav && resolvedSlug !== 'nizar-studio' && cfg.studioName) {
          const words = String(cfg.studioName).trim().split(/\s+/).filter(Boolean);
          const initials = (words.length >= 2 ? (words[0][0] + words[1][0]) : String(cfg.studioName).slice(0, 2)).toUpperCase();
          const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="${cfg.bgColor || '#0a0a0a'}"/><rect x="3" y="3" width="58" height="58" rx="11" fill="none" stroke="${cfg.accentColor || '#c9a96e'}" stroke-width="2.5"/><text x="32" y="42" text-anchor="middle" font-family="Georgia,serif" font-size="26" font-weight="700" fill="${cfg.accentColor || '#c9a96e'}">${initials}</text></svg>`;
          fav = 'data:image/svg+xml,' + encodeURIComponent(svg);
        }
        if (fav) {
          html = html.replace(/href="\/favicon-32x32\.png"/i, `href="${fav.replace(/"/g, '&quot;')}"`);
          html = html.replace(/href="\/favicon-16x16\.png"/i, `href="${fav.replace(/"/g, '&quot;')}"`);
          html = html.replace(/href="\/apple-touch-icon\.png"/i, `href="${fav.replace(/"/g, '&quot;')}"`);
        }
        if (cfg.geoLocation) {
          html = html.replace(/<meta name="geo\.placename" content="[^"]*"/i, `<meta name="geo.placename" content="${cfg.geoLocation.replace(/"/g, '&quot;')}"`);
        }
        if (cfg.geoRegion) {
          html = html.replace(/<meta name="geo\.region" content="[^"]*"/i, `<meta name="geo.region" content="${cfg.geoRegion.replace(/"/g, '&quot;')}"`);
        }
        const canonical = cfg.customDomain ? `https://${cfg.customDomain.replace(/^https?:\/\//i, '')}/` : `https://${resolvedSlug}.weddingclicks.us/`;
        html = html.replace(/<link rel="canonical" href="[^"]*"/i, `<link rel="canonical" href="${canonical}"`);
        html = html.replace(/<meta property="og:url" content="[^"]*"/i, `<meta property="og:url" content="${canonical}"`);
        res.end(html);
        return;
      } catch (_) {}
    }
  }

  fs.createReadStream(filePath).pipe(res);
});

server.listen(PORT, () => {
  console.log(`\n✨ Nizar Naseer Studio — Local Pixieset Suite running!`);
  console.log(`   🌐 Website       : http://localhost:${PORT}/`);
  console.log(`   📸 Client Portal : http://localhost:${PORT}/portal.html`);
  console.log(`   🖼️ Demo Gallery  : http://localhost:${PORT}/client-gallery.html?id=GAL-DEMO01&key=demo123456`);
  console.log(`   👨‍👩‍👧‍👦 Demo Family   : http://localhost:${PORT}/client-gallery.html?id=GAL-DEMO01&share=family123456`);
  console.log(`   ⚙️ Admin Center  : http://localhost:${PORT}/admin.html\n`);
});
