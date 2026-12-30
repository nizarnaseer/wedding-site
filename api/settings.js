// api/settings.js — Generic GET/POST config endpoint for Upstash Redis configuration keys
module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(200).end();

  const url   = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return res.status(200).json({ success: false, error: 'Redis env vars not set', fallback: true });

  // Read key parameter from query (GET) or body (POST)
  let body = req.body;
  if (typeof body === 'string') {
    try {
      body = JSON.parse(body);
    } catch (e) {}
  }

  // Handle WhatsApp Notification requests from frontend
  const { action, message } = body || {};
  const qAction = req.query?.action || action || '';

  async function redisCmd(...args) {
    const r = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(args),
    });
    const j = await r.json();
    return j.result;
  }

  const DEFAULT_SAAS_PACKAGES = {
    free:   { id: 'free',   name: 'Starter',       limitGB: 10,   priceRM: 0 },
    pro:    { id: 'pro',    name: 'Pro Studio',    limitGB: 100,  priceRM: 39 },
    studio: { id: 'studio', name: 'Master Studio', limitGB: 500,  priceRM: 79 },
    agency: { id: 'agency', name: 'Agency Elite',  limitGB: 1000, priceRM: 149 },
  };

  async function getSaasPackages() {
    const raw = await redisCmd('GET', 'saas_packages');
    if (!raw) return DEFAULT_SAAS_PACKAGES;
    try { return { ...DEFAULT_SAAS_PACKAGES, ...JSON.parse(raw) }; } catch { return DEFAULT_SAAS_PACKAGES; }
  }

  /* ── SUBSCRIPTION CHECKOUT (ToyyibPay / Stripe / Instant Local Activation) ── */
  if (req.method === 'POST' && qAction === 'sub_checkout_create') {
    const { slug, planId } = body || {};
    if (!slug || !planId) return res.status(400).json({ error: 'Missing slug or planId' });
    const rawT = await redisCmd('GET', `tenant:${slug.toLowerCase()}`);
    if (!rawT) return res.status(404).json({ error: 'Studio not found' });
    const t = JSON.parse(rawT);
    const pkgMap = await getSaasPackages();
    const pkg = pkgMap[planId];
    if (!pkg) return res.status(400).json({ error: 'Invalid package plan' });

    const siteUrl = process.env.SITE_URL || 'http://localhost:3000';
    const subRef = 'SUB-' + Date.now().toString(36).toUpperCase();

    // If ToyyibPay Platform Key is set in env or Platform Settings, create a live FPX bill
    let toyyibSecret = process.env.TOYYIBPAY_SECRET_KEY;
    let toyyibCat    = process.env.TOYYIBPAY_CATEGORY_CODE;
    if (!toyyibSecret || !toyyibCat) {
      const rawTp = await redisCmd('GET', 'platform:toyyibpay');
      if (rawTp) {
        const tp = JSON.parse(rawTp);
        if (!toyyibSecret && tp.secretKey) toyyibSecret = tp.secretKey;
        if (!toyyibCat && tp.categoryCode) toyyibCat = tp.categoryCode;
      }
    }
    if (toyyibSecret && toyyibCat && pkg.priceRM > 0) {
      try {
        const form = new URLSearchParams({
          userSecretKey: toyyibSecret,
          categoryCode: toyyibCat,
          billName: `${pkg.name} Plan`,
          billDescription: `${pkg.limitGB} GB Cloud Storage for ${t.studioName}`,
          billPriceSetting: '1',
          billPayorInfo: '1',
          billAmount: String(Math.round(pkg.priceRM * 100)),
          billReturnUrl: `${siteUrl}/saas?sub_paid=1&slug=${encodeURIComponent(t.slug)}&plan=${encodeURIComponent(pkg.id)}&ref=${subRef}`,
          billCallbackUrl: `${siteUrl}/api/settings?action=sub_checkout_confirm`,
          billExternalReferenceNo: subRef,
          billTo: t.studioName,
          billEmail: t.email,
          billPhone: t.phone || '01118736810',
        });
        const tpRes = await fetch('https://toyyibpay.com/index.php/api/createBill', { method: 'POST', body: form });
        const tpJson = await tpRes.json();
        if (Array.isArray(tpJson) && tpJson[0]?.BillCode) {
          return res.status(200).json({
            ok: true,
            mode: 'toyyibpay',
            subRef,
            paymentUrl: `https://toyyibpay.com/${tpJson[0].BillCode}`,
            package: pkg,
          });
        }
      } catch (e) {}
    }

    // If Stripe Secret Key is set, create a recurring monthly Stripe Checkout Session
    if (process.env.STRIPE_SECRET_KEY && pkg.priceRM > 0) {
      try {
        const stripeParams = new URLSearchParams({
          mode: 'subscription',
          success_url: `${siteUrl}/saas?sub_paid=1&slug=${encodeURIComponent(t.slug)}&plan=${encodeURIComponent(pkg.id)}&ref=${subRef}`,
          cancel_url: `${siteUrl}/saas?sub_cancelled=1`,
          customer_email: t.email,
          'line_items[0][price_data][currency]': 'myr',
          'line_items[0][price_data][product_data][name]': `${pkg.name} Studio Plan (${pkg.limitGB} GB)`,
          'line_items[0][price_data][recurring][interval]': 'month',
          'line_items[0][price_data][unit_amount]': String(Math.round(pkg.priceRM * 100)),
          'line_items[0][quantity]': '1',
          'metadata[slug]': t.slug,
          'metadata[planId]': pkg.id,
          'metadata[subRef]': subRef,
        });
        const stRes = await fetch('https://api.stripe.com/v1/checkout/sessions', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${process.env.STRIPE_SECRET_KEY}`,
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: stripeParams,
        });
        const stJson = await stRes.json();
        if (stRes.ok && stJson.url) {
          return res.status(200).json({ ok: true, mode: 'stripe', subRef, paymentUrl: stJson.url, package: pkg });
        }
      } catch (e) {}
    }

    return res.status(200).json({ ok: true, mode: 'modal', subRef, package: pkg });
  }

  if (req.method === 'POST' && qAction === 'sub_checkout_confirm') {
    const { slug, planId, subRef, method } = body || {};
    if (!slug || !planId) return res.status(400).json({ error: 'Missing slug or planId' });
    const rawT = await redisCmd('GET', `tenant:${slug.toLowerCase()}`);
    if (!rawT) return res.status(404).json({ error: 'Studio not found' });
    const t = JSON.parse(rawT);
    const pkgMap = await getSaasPackages();
    const pkg = pkgMap[planId];
    if (!pkg) return res.status(400).json({ error: 'Invalid package' });

    t.plan = pkg.id;
    t.planLabel = `${pkg.name} (${pkg.limitGB} GB Partition)`;
    t.storageLimitBytes = Number(pkg.limitGB) * 1024 * 1024 * 1024;
    t.subscriptionStatus = 'active';
    t.lastPaymentRef = subRef || ('SUB-' + Date.now().toString(36).toUpperCase());
    t.lastPaymentMethod = method || 'FPX';
    t.lastPaidAt = new Date().toISOString();
    await redisCmd('SET', `tenant:${t.slug}`, JSON.stringify(t));
    try {
      await notifyPlatformOwner(
        `WeddingClicks Plan Upgrade: ${t.studioName} (${pkg.name})`,
        `💰 *SaaS Plan Upgrade!*\nStudio: ${t.studioName} (?studio=${t.slug})\nPlan: ${pkg.name} (RM ${pkg.priceRM}/mo)\nMethod: ${t.lastPaymentMethod}\nRef: ${t.lastPaymentRef}`
      );
    } catch (_) {}
    delete t.passwordHash;
    return res.status(200).json({ ok: true, tenant: t });
  }

  /* ── STORAGE ADD-ON PACKS (Configurable in Admin -> SaaS Plans) ── */
  async function getSaasAddons() {
    const raw = await redisCmd('GET', 'saas_addons');
    const defaults = {
      addon_500gb: { id: 'addon_500gb', label: '+500 GB Add-On', addGB: 500, priceRM: 25 },
      addon_1tb:   { id: 'addon_1tb',   label: '+1 TB Add-On',   addGB: 1000, priceRM: 45 },
    };
    if (!raw) return defaults;
    try { return { ...defaults, ...JSON.parse(raw) }; } catch { return defaults; }
  }

  if (req.method === 'POST' && qAction === 'sub_addon_purchase') {
    const { slug, addonId } = body || {};
    const addons = await getSaasAddons();
    const addon = addons[addonId];
    if (!slug || !addon) return res.status(400).json({ error: 'Invalid studio or add-on pack' });
    const rawT = await redisCmd('GET', `tenant:${slug.toLowerCase()}`);
    if (!rawT) return res.status(404).json({ error: 'Studio not found' });
    const t = JSON.parse(rawT);

    const addBytes = addon.addGB * 1024 * 1024 * 1024;
    const TOTAL_POOL_BYTES = 5 * 1024 * 1024 * 1024 * 1024;
    const slugs = (await redisCmd('SMEMBERS', 'tenant-slugs')) || [];
    let allocated = 0;
    for (const s of slugs) {
      const r = await redisCmd('GET', `tenant:${s}`);
      if (r) allocated += Number(JSON.parse(r).storageLimitBytes || 0);
    }
    if (allocated + addBytes > TOTAL_POOL_BYTES) {
      return res.status(403).json({ error: 'Storage pool capacity reached for this add-on.' });
    }

    t.storageLimitBytes = (Number(t.storageLimitBytes) || 0) + addBytes;
    const totalGB = Math.round(t.storageLimitBytes / (1024 * 1024 * 1024));
    t.planLabel = `${t.planLabel.split(' + ')[0]} + ${addon.label} (${totalGB} GB Total)`;
    t.lastAddonAt = new Date().toISOString();
    await redisCmd('SET', `tenant:${t.slug}`, JSON.stringify(t));
    delete t.passwordHash;
    return res.status(200).json({ ok: true, tenant: t, addon });
  }

  /* ── AUTO-PURGE CANCELLED / UNPAID ACCOUNTS (>14 DAYS PAST GRACE) ── */
  if (req.method === 'POST' && qAction === 'tenant_purge_unpaid') {
    const slugs = (await redisCmd('SMEMBERS', 'tenant-slugs')) || [];
    const graceMs = 14 * 86400000;
    let purgedCount = 0;
    for (const s of slugs) {
      const r = await redisCmd('GET', `tenant:${s}`);
      if (!r) continue;
      const t = JSON.parse(r);
      if (t.subscriptionStatus === 'cancelled' && t.cancelledAt && (Date.now() - new Date(t.cancelledAt).getTime() > graceMs)) {
        t.storageUsedBytes = 0;
        t.purgedAt = new Date().toISOString();
        await redisCmd('SET', `tenant:${s}`, JSON.stringify(t));
        purgedCount++;
      }
    }
    return res.status(200).json({ ok: true, purgedCount });
  }

  /* ── SERVER-SIDE STUDIO SITE RENDERER (WhatsApp/OG Crawler & Per-Studio SEO) ── */
  if (qAction === 'render_site') {
    const fs = require('fs');
    const path = require('path');
    let slug = (req.query?.studio || '').toLowerCase().trim();
    const rawHost = (req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].split(':')[0].toLowerCase().trim();
    if (!slug && rawHost) {
      const mapped = await redisCmd('GET', `domain:${rawHost}`);
      if (mapped) slug = mapped;
      else {
        const parts = rawHost.split('.');
        if (parts.length >= 3 && parts[0] !== 'www') slug = parts[0];
      }
    }
    slug = slug || 'nizar-studio';

    const filePath = path.join(__dirname, '..', 'studio-site.html');
    let html = fs.readFileSync(filePath, 'utf8');
    const rawCfg = await redisCmd('GET', `site_customizer:${slug}`);
    if (rawCfg) {
      try {
        const cfg = JSON.parse(rawCfg);
        const esc = (s) => String(s || '').replace(/"/g, '&quot;');
        const seoTitle = cfg.seoTitle || (cfg.studioName ? `${cfg.studioName} — ${cfg.heroTitle || 'Photography & Studio'}` : '');
        const seoDesc = cfg.seoDesc || cfg.heroSubtitle || cfg.bio || '';
        const ogImg = cfg.ogImage || cfg.heroImage || cfg.logoUrl || '';
        const canonical = cfg.customDomain ? `https://${cfg.customDomain.replace(/^https?:\/\//i, '')}/` : `https://www.weddingclicks.us/?studio=${encodeURIComponent(slug)}`;

        if (seoTitle) {
          html = html.replace(/<title>[^<]*<\/title>/i, `<title>${seoTitle.replace(/</g, '&lt;')}</title>`);
          html = html.replace(/<meta property="og:title" content="[^"]*"/i, `<meta property="og:title" content="${esc(seoTitle)}"`);
          html = html.replace(/<meta name="twitter:title" content="[^"]*"/i, `<meta name="twitter:title" content="${esc(seoTitle)}"`);
        }
        if (seoDesc) {
          html = html.replace(/<meta name="description" content="[^"]*"/i, `<meta name="description" content="${esc(seoDesc)}"`);
          html = html.replace(/<meta property="og:description" content="[^"]*"/i, `<meta property="og:description" content="${esc(seoDesc)}"`);
          html = html.replace(/<meta name="twitter:description" content="[^"]*"/i, `<meta name="twitter:description" content="${esc(seoDesc)}"`);
        }
        if (ogImg) {
          const absImg = ogImg.startsWith('http') ? ogImg : `https://www.weddingclicks.us${ogImg.startsWith('/') ? '' : '/'}${ogImg}`;
          html = html.replace(/<meta property="og:image" content="[^"]*"/i, `<meta property="og:image" content="${esc(absImg)}"`);
          html = html.replace(/<meta name="twitter:image" content="[^"]*"/i, `<meta name="twitter:image" content="${esc(absImg)}"`);
        }
        if (cfg.studioName) {
          html = html.replace(/<meta property="og:site_name" content="[^"]*"/i, `<meta property="og:site_name" content="${esc(cfg.studioName)}"`);
        }
        html = html.replace(/<link rel="canonical" href="[^"]*"/i, `<link rel="canonical" href="${esc(canonical)}"`);
        html = html.replace(/<meta property="og:url" content="[^"]*"/i, `<meta property="og:url" content="${esc(canonical)}"`);
        const fav = cfg.faviconUrl || cfg.logoUrl || '';
        if (fav) {
          html = html.replace(/href="\/favicon-32x32\.png"/i, `href="${esc(fav)}"`);
          html = html.replace(/href="\/favicon-16x16\.png"/i, `href="${esc(fav)}"`);
          html = html.replace(/href="\/apple-touch-icon\.png"/i, `href="${esc(fav)}"`);
        }

        // Automatic LocalBusiness / PhotographyBusiness JSON-LD & City-Targeted Keywords
        const city = (cfg.city || 'Kuala Lumpur').trim();
        const sName = cfg.studioName || 'WeddingClicks Studio';
        const kwList = [
          `Wedding Photographer ${city}`,
          `Jurufoto Perkahwinan ${city}`,
          `Jurufoto Nikah ${city}`,
          `Pakej Nikah Sanding Tunang ${city}`,
          `Pre-Wedding Photographer ${city}`,
          sName
        ].join(', ');
        const sameAs = [cfg.instagramUrl, cfg.facebookUrl, cfg.tiktokUrl, cfg.googleReviewUrl].filter(Boolean);
        const ldJson = {
          '@context': 'https://schema.org',
          '@graph': [
            {
              '@type': 'PhotographyBusiness',
              name: sName,
              url: canonical,
              description: seoDesc || `${sName} — Wedding, Nikah, Sanding & Portrait Photography in ${city}.`,
              image: ogImg ? (ogImg.startsWith('http') ? ogImg : `https://www.weddingclicks.us${ogImg.startsWith('/') ? '' : '/'}${ogImg}`) : 'https://www.weddingclicks.us/og-image.jpg',
              telephone: cfg.whatsapp ? `+${String(cfg.whatsapp).replace(/[^0-9]/g, '')}` : undefined,
              address: {
                '@type': 'PostalAddress',
                addressLocality: city,
                addressCountry: 'MY'
              },
              areaServed: { '@type': 'City', name: city },
              priceRange: 'RM 350 - RM 4,500',
              ...(sameAs.length ? { sameAs } : {})
            },
            {
              '@type': 'FAQPage',
              mainEntity: [
                {
                  '@type': 'Question',
                  name: `How do we book ${sName} in ${city}?`,
                  acceptedAnswer: {
                    '@type': 'Answer',
                    text: `Choose a package on ${sName}'s website, select your event date, and pay your booking deposit via ToyyibPay FPX, DuitNow QR, or Bank Transfer.`
                  }
                },
                {
                  '@type': 'Question',
                  name: 'How are wedding photos delivered to couples and guests?',
                  acceptedAnswer: {
                    '@type': 'Answer',
                    text: `Photos are delivered in a private online gallery with AI Face Recognition ("Find My Photos"), ZIP downloads, and a separate Family Share QR link.`
                  }
                }
              ]
            }
          ]
        };
        const seoInject = `<meta name="geo.region" content="MY"/>\n<meta name="geo.placename" content="${esc(city)}, Malaysia"/>\n<meta name="keywords" content="${esc(kwList)}"/>\n<script type="application/ld+json">${JSON.stringify(ldJson).replace(/</g, '\\u003c')}</script>`;
        html = html.replace(/<\/head>/i, `${seoInject}\n</head>`);
      } catch (_) {}
    }
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    res.statusCode = 200;
    return res.end(html);
  }

  /* ── CUSTOM SUBDOMAIN & CUSTOM DOMAIN RESOLVER ── */
  if (qAction === 'resolve_host') {
    const rawHost = (req.query?.host || req.headers.host || '').split(':')[0].toLowerCase().trim();
    if (!rawHost) return res.status(200).json({ ok: true, slug: null });

    // 1. Check explicit custom domain mapping (e.g., alivisuals.com -> ali-visuals)
    const mappedSlug = await redisCmd('GET', `domain:${rawHost}`);
    if (mappedSlug) return res.status(200).json({ ok: true, slug: mappedSlug, via: 'custom_domain' });

    // 2. Check wildcard subdomain (e.g., ali-visuals.weddingclicks.us or ali-visuals.localhost)
    const parts = rawHost.split('.');
    if ((rawHost.endsWith('.localhost') && parts.length === 2) || (parts.length >= 3 && parts[0] !== 'www')) {
      const sub = parts[0];
      const exists = await redisCmd('GET', `tenant:${sub}`);
      if (exists) return res.status(200).json({ ok: true, slug: sub, via: 'subdomain' });
    }
    return res.status(200).json({ ok: true, slug: null });
  }

  /* ── PER-STUDIO WEBSITE CUSTOMIZER (Hero, Colors, Bio, Toggles, Custom Domain) ── */
  if (qAction === 'site_customizer_get') {
    const slug = (req.query?.slug || 'nizar-studio').trim().toLowerCase();
    const raw = await redisCmd('GET', `site_customizer:${slug}`);
    const tRaw = await redisCmd('GET', `tenant:${slug}`);
    const tenant = tRaw ? JSON.parse(tRaw) : null;
    const defaults = {
      slug,
      studioName: tenant?.studioName || 'Nizar Naseer Studio',
      heroEyebrow: 'Fine Art Wedding Photography',
      heroTitle: 'Timeless Moments, Crafted With Soul',
      heroSubtitle: 'Preserving your most cherished celebrations with editorial elegance.',
      heroImage: '',
      accentColor: '#c9a84c',
      bio: '',
      whatsapp: tenant?.phone || '601118736810',
      showStudioBooking: false,
      showAiAdvisor: true,
      showReviews: true,
    };
    const saved = raw ? JSON.parse(raw) : {};
    return res.status(200).json({ ok: true, config: { ...defaults, ...saved } });
  }

  if (qAction === 'verify_domain') {
    const rawDom = String(req.query?.domain || '').toLowerCase().replace(/^https?:\/\//, '').split('/')[0].split(':')[0].trim();
    if (!rawDom || !rawDom.includes('.')) return res.status(400).json({ ok: false, error: 'Enter a valid domain like yourstudio.com' });
    try {
      const dns = require('dns').promises;
      let cname = [], aRecs = [];
      try { cname = await dns.resolveCname(rawDom); } catch (_) {}
      try { aRecs = await dns.resolve4(rawDom); } catch (_) {}
      const pointsToVercel = cname.some(c => c.toLowerCase().includes('vercel-dns.com')) || aRecs.includes('76.76.21.21');
      return res.status(200).json({ ok: true, domain: rawDom, pointsToVercel, cname, aRecs });
    } catch (e) {
      return res.status(200).json({ ok: true, domain: rawDom, pointsToVercel: false, cname: [], aRecs: [] });
    }
  }

  if (req.method === 'POST' && qAction === 'ai_concierge') {
    const message = String(body?.message || '').trim();
    const history = Array.isArray(body?.history) ? body.history.slice(-6) : [];
    if (!message) return res.status(400).json({ error: 'Message required' });
    const geminiKey = process.env.GEMINI_API_KEY || process.env.GOOGLE_AI_API_KEY;
    if (geminiKey) {
      let lastErr = null;
      const tryModel = async (model) => {
        const sys = 'You are the WeddingClicks AI Concierge on weddingclicks.us. Be warm, natural, concise (2-4 sentences), and helpful in English or Bahasa Melayu depending on the user. WeddingClicks is an AI-powered platform for photography studios: Starter RM 0/mo (10 GB, 50% smart optimize, 30-day galleries, 3 contracts, 15% print store fee), Pro Studio (100 GB, 20% optimize, permanent galleries, custom domain, unlimited contracts, 0% print fee), Master Studio & Agency (500 GB-1 TB, 0% untouched originals). Features: AI Face Recognition & Grouping ("Sort Same Face"), AI Guest Selfie Finder, Pre-Upload Blur & Duplicate Culler, 9:16 TikTok/Reels Maker, 10 Luxury Themes + WordPress-style Visual Builder, EN/BM toggle, AI Booking Reply Drafter, ToyyibPay FPX & DuitNow QR (0% booking commission). Handle casual greetings and typos warmly.';
        const contents = [
          ...history.map(h => ({ role: h.role === 'user' ? 'user' : 'model', parts: [{ text: String(h.text || '') }] })),
          { role: 'user', parts: [{ text: message }] }
        ];
        const mName = model.startsWith('models/') ? model.slice(7) : model;
        const gRes = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${mName}:generateContent?key=${encodeURIComponent(geminiKey)}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: sys }] },
            contents,
            generationConfig: { temperature: 0.65, maxOutputTokens: 500, thinkingConfig: { thinkingBudget: 0 } }
          })
        });
        if (gRes.ok) {
          const gJson = await gRes.json();
          const text = gJson?.candidates?.[0]?.content?.parts?.[0]?.text;
          if (text) return { ok: true, model: mName, text: text.trim() };
        }
        lastErr = `${mName}:${gRes.status}`;
        return { ok: false };
      };

      for (const m of ['gemini-flash-latest', 'gemini-2.5-flash', 'gemini-2.0-flash-lite', 'gemini-1.5-flash']) {
        try {
          const r = await tryModel(m);
          if (r.ok) return res.status(200).json({ ok: true, mode: 'gemini', model: r.model, reply: r.text });
        } catch (e) { lastErr = e.message; }
      }
      // Auto-discover available generateContent model on this API key
      try {
        const listRes = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(geminiKey)}`);
        if (listRes.ok) {
          const listJson = await listRes.json();
          const cand = (listJson.models || []).find(m =>
            (m.supportedGenerationMethods || []).includes('generateContent') &&
            /gemini/i.test(m.name) &&
            !/embedding|vision|tts|image|audio/i.test(m.name)
          );
          if (cand) {
            const r = await tryModel(cand.name);
            if (r.ok) return res.status(200).json({ ok: true, mode: 'gemini', model: r.model, reply: r.text });
          }
        } else {
          lastErr = `list:${listRes.status}`;
        }
      } catch (e) { lastErr = e.message; }

      return res.status(200).json({ ok: true, mode: 'local', geminiStatus: lastErr, reply: null });
    }
    return res.status(200).json({ ok: true, mode: 'local', hasKey: false, reply: null });
  }

  if (req.method === 'POST' && qAction === 'site_customizer_save') {
    const slug = (body?.slug || 'nizar-studio').trim().toLowerCase();
    const cfg = body?.config || {};
    await redisCmd('SET', `site_customizer:${slug}`, JSON.stringify(cfg));
    let vercelDomainAdded = false;
    if (cfg.customDomain) {
      const cleanDomain = String(cfg.customDomain).toLowerCase().replace(/^https?:\/\//, '').split('/')[0].split(':')[0].trim();
      if (cleanDomain) {
        await redisCmd('SET', `domain:${cleanDomain}`, slug);
        const vToken = process.env.VERCEL_TOKEN;
        const vProj = process.env.VERCEL_PROJECT_ID;
        if (vToken && vProj) {
          try {
            const vTeam = process.env.VERCEL_TEAM_ID ? `?teamId=${encodeURIComponent(process.env.VERCEL_TEAM_ID)}` : '';
            const vRes = await fetch(`https://api.vercel.com/v10/projects/${encodeURIComponent(vProj)}/domains${vTeam}`, {
              method: 'POST',
              headers: { Authorization: `Bearer ${vToken}`, 'Content-Type': 'application/json' },
              body: JSON.stringify({ name: cleanDomain })
            });
            vercelDomainAdded = vRes.ok;
          } catch (_) {}
        }
      }
    }
    return res.status(200).json({ ok: true, config: cfg, vercelDomainAdded });
  }

  /* ── CENTRAL PLATFORM ENQUIRY ROUTER (?action=send_enquiry) ── */
  if (req.method === 'POST' && qAction === 'send_enquiry') {
    const { slug = 'nizar-studio', name, email, subject, message } = body || {};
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
    await redisCmd('SET', `enquiry:${enqId}`, JSON.stringify({ id: enqId, slug: cleanSlug, studioName, recipientEmail, name, email, subject: subject || 'Website Enquiry', message, createdAt: new Date().toISOString() }));
    await redisCmd('SADD', `enquiry-ids:${cleanSlug}`, enqId);

    if (process.env.RESEND_API_KEY) {
      const rRes = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          from: process.env.RESEND_FROM_EMAIL || `${studioName} via WeddingClicks <noreply@weddingclicks.us>`,
          to: [recipientEmail],
          reply_to: email,
          subject: `[New Enquiry] ${subject || 'Website Contact'} — ${name}`,
          text: `Studio: ${studioName}\nFrom: ${name} (${email})\nSubject: ${subject || '-'}\n\n${message}`,
        }),
      });
      if (rRes.ok) return res.status(200).json({ ok: true, id: enqId, recipientEmail, driver: 'resend' });
    }
    return res.status(200).json({ ok: true, id: enqId, recipientEmail, driver: 'local_saved' });
  }

  /* ── PER-STUDIO ANALYTICS (Page Views, Package Clicks, Gallery Downloads) ── */
  if (qAction === 'analytics_track' && req.method === 'POST') {
    const slug = (body?.slug || 'nizar-studio').toLowerCase().trim();
    const ev = body?.event || 'page_view';
    const raw = await redisCmd('GET', `analytics:${slug}`);
    const stats = raw ? JSON.parse(raw) : { pageViews: 0, packageClicks: 0, galleryDownloads: 0 };
    if (ev === 'page_view') stats.pageViews = (stats.pageViews || 0) + 1;
    if (ev === 'package_click') stats.packageClicks = (stats.packageClicks || 0) + 1;
    if (ev === 'gallery_download') stats.galleryDownloads = (stats.galleryDownloads || 0) + 1;
    stats.updatedAt = new Date().toISOString();
    await redisCmd('SET', `analytics:${slug}`, JSON.stringify(stats));
    return res.status(200).json({ ok: true, stats });
  }

  if (qAction === 'analytics_get') {
    const slug = (req.query?.slug || 'nizar-studio').toLowerCase().trim();
    const raw = await redisCmd('GET', `analytics:${slug}`);
    const stats = raw ? JSON.parse(raw) : { pageViews: 0, packageClicks: 0, galleryDownloads: 0 };
    return res.status(200).json({ ok: true, stats });
  }

  /* ── SUBSCRIPTION RENEWAL & EXPIRY REMINDERS ── */
  if (qAction === 'sub_renewal_reminders') {
    const slugs = (await redisCmd('SMEMBERS', 'tenant-slugs')) || [];
    const pkgMap = await getSaasPackages();
    const now = Date.now();
    const reminded = [];
    for (const s of slugs) {
      const raw = await redisCmd('GET', `tenant:${s}`);
      if (!raw) continue;
      const t = JSON.parse(raw);
      const pkg = pkgMap[t.plan];
      if (!pkg || Number(pkg.priceRM || 0) <= 0) continue;
      const lastPaid = new Date(t.lastPaidAt || t.createdAt || now).getTime();
      const nextDue = lastPaid + 30 * 86400000;
      const daysLeft = Math.ceil((nextDue - now) / 86400000);
      if (daysLeft <= 3) {
        const subject = `Renewal Reminder: Your WeddingClicks ${pkg.name} Plan (${daysLeft <= 0 ? 'Due Now' : daysLeft + ' days left'})`;
        const text = `Dear ${t.studioName},\n\nYour ${pkg.name} subscription (RM ${pkg.priceRM}/month · ${pkg.limitGB} GB storage) is ${daysLeft <= 0 ? 'due for renewal now' : `due in ${daysLeft} day(s)`}.\n\nRenew anytime from your Studio Admin or saas.html to keep your client galleries active.\n\nWarm regards,\nWeddingClicks Platform Team`;
        if (process.env.RESEND_API_KEY) {
          await fetch('https://api.resend.com/emails', {
            method: 'POST',
            headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ from: process.env.RESEND_FROM_EMAIL || 'WeddingClicks <noreply@weddingclicks.us>', to: [t.email], subject, text })
          }).catch(() => {});
        }
        reminded.push({ slug: t.slug, email: t.email, plan: pkg.name, daysLeft });
      }
    }
    return res.status(200).json({ ok: true, remindedCount: reminded.length, reminded });
  }

  /* ── PACKAGE STORAGE DISTRIBUTION RULES (5 TB POOL) ── */
  if (qAction === 'platform_toyyibpay') {
    if (req.method === 'GET') {
      const raw = await redisCmd('GET', 'platform:toyyibpay');
      const tp = raw ? JSON.parse(raw) : {};
      return res.status(200).json({ ok: true, configured: !!(tp.secretKey && tp.categoryCode), categoryCode: tp.categoryCode || '' });
    }
    if (req.method === 'POST') {
      const { secretKey, categoryCode } = body || {};
      await redisCmd('SET', 'platform:toyyibpay', JSON.stringify({
        secretKey: String(secretKey || '').trim(),
        categoryCode: String(categoryCode || '').trim(),
      }));
      return res.status(200).json({ ok: true });
    }
  }

  if (qAction === 'platform_fonnte') {
    if (req.method === 'GET') {
      const raw = await redisCmd('GET', 'platform:fonnte');
      const fn = raw ? JSON.parse(raw) : {};
      const hasEnv = !!process.env.FONNTE_TOKEN;
      return res.status(200).json({ ok: true, configured: !!(fn.token || hasEnv), testPhone: fn.testPhone || '' });
    }
    if (req.method === 'POST') {
      const { token, testPhone, sendTest } = body || {};
      const existingRaw = await redisCmd('GET', 'platform:fonnte');
      const existing = existingRaw ? JSON.parse(existingRaw) : {};
      const nextToken = (token !== undefined && String(token).trim()) ? String(token).trim() : (existing.token || process.env.FONNTE_TOKEN || '');
      const nextPhone = testPhone !== undefined ? String(testPhone).trim() : (existing.testPhone || '');
      await redisCmd('SET', 'platform:fonnte', JSON.stringify({ token: nextToken, testPhone: nextPhone }));
      let testOk = false;
      if (sendTest && nextToken && nextPhone) {
        testOk = await sendWhatsApp(`✅ WeddingClicks Fonnte WhatsApp is connected and working!`, nextPhone, nextToken);
      }
      return res.status(200).json({ ok: true, configured: !!nextToken, testOk });
    }
  }

  if (qAction === 'saas_packages') {
    if (req.method === 'GET') {
      return res.status(200).json({ ok: true, packages: await getSaasPackages(), addons: await getSaasAddons() });
    }
    if (req.method === 'POST' && body?.packages) {
      await redisCmd('SET', 'saas_packages', JSON.stringify(body.packages));
      if (body.addons) {
        await redisCmd('SET', 'saas_addons', JSON.stringify(body.addons));
      }
      return res.status(200).json({ ok: true, packages: await getSaasPackages(), addons: await getSaasAddons() });
    }
  }

  /* ── MULTI-TENANT PHOTOGRAPHER ACCOUNTS & 5TB PARTITION MANAGER ── */
  if (qAction === 'tenant_list') {
    res.setHeader('Cache-Control', 'no-store');
    const slugs = (await redisCmd('SMEMBERS', 'tenant-slugs')) || [];
    const tenants = [];
    for (const s of slugs) {
      const raw = await redisCmd('GET', `tenant:${s}`);
      if (!raw) continue;
      const t = JSON.parse(raw);
      delete t.passwordHash;
      tenants.push(t);
    }
    const TOTAL_POOL_BYTES = 5 * 1024 * 1024 * 1024 * 1024; // 5 TB Google Drive Pool
    const allocatedBytes = tenants.reduce((sum, t) => sum + (Number(t.storageLimitBytes) || 0), 0);
    const usedBytes = tenants.reduce((sum, t) => sum + (Number(t.storageUsedBytes) || 0), 0);
    return res.status(200).json({ ok: true, tenants, totalPoolBytes: TOTAL_POOL_BYTES, allocatedBytes, usedBytes });
  }

  if (qAction === 'check_slug') {
    const rawSlug = (req.query?.slug || '').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-|-$/g, '');
    if (!rawSlug || rawSlug.length < 2) return res.status(200).json({ ok: true, available: false, slug: rawSlug, reason: 'Too short' });
    const reserved = ['www', 'admin', 'api', 'portal', 'app', 'mail', 'smtp', 'weddingclicks'];
    if (reserved.includes(rawSlug)) return res.status(200).json({ ok: true, available: false, slug: rawSlug, suggestion: `${rawSlug}-studio` });
    const existing = await redisCmd('GET', `tenant:${rawSlug}`);
    return res.status(200).json({
      ok: true,
      available: !existing,
      slug: rawSlug,
      suggestion: existing ? `${rawSlug}-${Math.floor(10 + Math.random() * 89)}` : rawSlug
    });
  }

  if (qAction === 'tenant_get') {
    const slug = (req.query?.slug || '').trim().toLowerCase();
    if (!slug) return res.status(400).json({ error: 'Missing slug' });
    const raw = await redisCmd('GET', `tenant:${slug}`);
    if (!raw) return res.status(404).json({ error: 'Studio not found' });
    const t = JSON.parse(raw);
    delete t.passwordHash;
    return res.status(200).json({ ok: true, tenant: t });
  }

  if (req.method === 'POST' && qAction === 'tenant_signup') {
    const { studioName, slug, email, password, plan, phone } = body || {};
    const cleanPhone = String(phone || '').replace(/[^0-9]/g, '');
    const cleanSlug = (slug || studioName || '').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-|-$/g, '');
    if (!studioName || !cleanSlug || !email || !password) {
      return res.status(400).json({ error: 'Studio name, slug, email, and password are required.' });
    }
    const existing = await redisCmd('GET', `tenant:${cleanSlug}`);
    if (existing) return res.status(409).json({ error: `Studio URL "${cleanSlug}" is already taken.` });

    const pkgMap = await getSaasPackages();
    const chosen = pkgMap[plan] || pkgMap.free;
    const neededBytes = Number(chosen.limitGB) * 1024 * 1024 * 1024;

    // Enforce 5 TB Pool limit before distributing storage
    const TOTAL_POOL_BYTES = 5 * 1024 * 1024 * 1024 * 1024;
    const slugs = (await redisCmd('SMEMBERS', 'tenant-slugs')) || [];
    let allocatedBytes = 0;
    for (const s of slugs) {
      const r = await redisCmd('GET', `tenant:${s}`);
      if (r) allocatedBytes += Number(JSON.parse(r).storageLimitBytes || 0);
    }
    if (allocatedBytes + neededBytes > TOTAL_POOL_BYTES) {
      const leftGB = Math.max(0, Math.floor((TOTAL_POOL_BYTES - allocatedBytes) / (1024 * 1024 * 1024)));
      return res.status(403).json({
        error: `Not enough unallocated space in your 5 TB pool (${leftGB} GB left, package requires ${chosen.limitGB} GB).`
      });
    }

    const crypto = require('crypto');
    const passwordHash = crypto.createHash('sha256').update(String(password)).digest('hex');

    const tenant = {
      slug: cleanSlug,
      studioName: studioName.trim(),
      email: email.trim().toLowerCase(),
      passwordHash,
      plan: chosen.id,
      planLabel: `${chosen.name} (${chosen.limitGB} GB Partition)`,
      storageLimitBytes: neededBytes,
      storageUsedBytes: 0,
      drivePartitionFolder: `WeddingClicks_5TB/${cleanSlug}`,
      phone: cleanPhone || '',
      bankName: 'Maybank',
      bankAccount: '',
      qrUrl: '',
      toyyibKey: '',
      createdAt: new Date().toISOString(),
    };
    await redisCmd('SET', `tenant:${cleanSlug}`, JSON.stringify(tenant));
    await redisCmd('SADD', 'tenant-slugs', cleanSlug);

    // Seed clean isolated starter website, gallery & packages (so new studio never shows Nizar's personal data)
    const starterCustomizer = {
      slug: cleanSlug,
      studioName: tenant.studioName,
      heroEyebrow: 'Photography & Visual Storytelling',
      heroTitle: `Capturing Timeless Moments`,
      heroSubtitle: `Weddings · Portraits · Editorial · Events`,
      themePreset: 'obsidian',
      bgColor: '#0a0a0a',
      textColor: '#e8e4df',
      accentColor: '#c9a96e',
      whatsapp: cleanPhone || '',
      email: tenant.email,
      bio: `${tenant.studioName} specializes in authentic, story-driven wedding and portrait photography. Customize this bio anytime in your Studio Admin.`,
      showStudioBooking: false,
      showAiAdvisor: true,
    };
    const starterPackages = [
      { id: 'pkg_1', name: 'Solemnization / Engagement', price: 'RM 900', baseAmount: 900, category: 'photography', desc: 'Up to 4 hours coverage • All edited high-res photos • 30-day online gallery' },
      { id: 'pkg_2', name: 'Full-Day Wedding', price: 'RM 1,800', baseAmount: 1800, category: 'photography', desc: 'Up to 8 hours coverage • All edited high-res photos • Private & Family Share gallery' },
    ];
    const starterGallery = {
      albums: [
        {
          id: 'starter_1',
          title: 'Signature Portfolio',
          category: 'Weddings',
          photos: [
            { src: 'https://images.unsplash.com/photo-1519741497674-611481863552?w=1000&q=80', caption: 'Editorial Portrait' },
            { src: 'https://images.unsplash.com/photo-1511285560929-80b456fea0bc?w=1000&q=80', caption: 'Ceremony Moments' },
            { src: 'https://images.unsplash.com/photo-1522673607200-164d1b6ce486?w=1000&q=80', caption: 'Couple Session' },
          ]
        }
      ]
    };
    await redisCmd('SET', `site_customizer:${cleanSlug}`, JSON.stringify(starterCustomizer));
    await redisCmd('SET', `tenant_data:${cleanSlug}:site_packages`, JSON.stringify(starterPackages));
    await redisCmd('SET', `tenant_data:${cleanSlug}:gallery`, JSON.stringify(starterGallery));

    // Send formal Welcome & Package Limits Email to the photographer
    const reqHost = (req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
    const reqProto = (req.headers['x-forwarded-proto'] || (reqHost.includes('localhost') ? 'http' : 'https')).split(',')[0].trim();
    const siteUrl = process.env.SITE_URL || (reqHost ? `${reqProto}://${reqHost}` : 'https://www.weddingclicks.us');
    const studioLiveUrl = siteUrl.includes('localhost')
      ? `${siteUrl}/?studio=${cleanSlug}`
      : `${siteUrl}/?studio=${cleanSlug}`;
    const adminUrl = `${siteUrl}/admin?studio=${cleanSlug}`;
    const builderUrl = `${siteUrl}/?studio=${cleanSlug}&edit=1`;
    const priceLabel = Number(chosen.priceRM) > 0 ? `RM ${chosen.priceRM} / month` : 'Free Starter Plan (RM 0/month)';

    const welcomeSubject = `Welcome to WeddingClicks — Your Studio Account & Package Details (${tenant.studioName})`;
    const welcomeText = [
      `Dear ${tenant.studioName},`,
      ``,
      `Thank you for registering with WeddingClicks! Your photography studio account has been successfully created and is ready to use.`,
      ``,
      `ACCOUNT & PACKAGE SUMMARY`,
      `----------------------------------------`,
      `Studio Name       : ${tenant.studioName}`,
      `Account Email     : ${tenant.email}`,
      `Active Plan       : ${chosen.name} (${priceLabel})`,
      `Cloud Storage     : ${chosen.limitGB} GB Dedicated Storage`,
      `Live Website      : ${studioLiveUrl}`,
      `Studio Admin Hub  : ${adminUrl}`,
      `Visual Builder    : ${builderUrl}`,
      ``,
      `INCLUDED IN YOUR PLAN`,
      `• Customisable Portfolio Website (10 Themes + Live Visual Builder)`,
      `• Client Galleries (30-Day Countdown, PIN Protection & Family Share Link)`,
      `• Online Booking, Automated Invoices, Receipts & WhatsApp Reminders`,
      `• Print & Album Add-On Store`,
      ``,
      `Enjoy building your studio brand with WeddingClicks. Should you require any assistance, simply reply to this email.`,
      ``,
      `Warm regards,`,
      `WeddingClicks Platform Team`,
    ].join('\n');

    const welcomeHtml = `
      <div style="font-family:Georgia,'Times New Roman',serif;max-width:620px;margin:0 auto;background:#ffffff;color:#141210;border:1px solid #e5e0d8;border-radius:12px;overflow:hidden;">
        <div style="padding:28px 32px;background:#faf8f5;border-bottom:1px solid #e5e0d8;text-align:center;">
          <div style="font-family:Arial,sans-serif;font-size:11px;letter-spacing:3px;text-transform:uppercase;color:#8c6d46;font-weight:700;margin-bottom:6px;">WeddingClicks Studio Platform</div>
          <h1 style="margin:0;font-size:26px;font-weight:500;color:#141210;">Welcome, ${tenant.studioName}</h1>
        </div>
        <div style="padding:28px 32px;font-family:Arial,sans-serif;font-size:14px;line-height:1.7;color:#44403c;">
          <p>Dear <strong>${tenant.studioName}</strong>,</p>
          <p>Thank you for creating your account with <strong>WeddingClicks</strong>. Your studio workspace, dedicated cloud storage, and customisable website are now active.</p>
          <div style="background:#faf8f5;border:1px solid #e5e0d8;border-radius:10px;padding:18px 20px;margin:20px 0;">
            <div style="font-size:11px;letter-spacing:2px;text-transform:uppercase;color:#8c6d46;font-weight:700;margin-bottom:10px;">Your Package &amp; Storage Limits</div>
            <table style="width:100%;border-collapse:collapse;font-size:13px;color:#141210;">
              <tr><td style="padding:6px 0;color:#78716c;">Selected Plan</td><td style="padding:6px 0;text-align:right;font-weight:700;">${chosen.name} (${priceLabel})</td></tr>
              <tr><td style="padding:6px 0;color:#78716c;">Cloud Storage</td><td style="padding:6px 0;text-align:right;font-weight:700;color:#8c6d46;">${chosen.limitGB} GB Cloud Storage</td></tr>
              <tr><td style="padding:6px 0;color:#78716c;">Live Website</td><td style="padding:6px 0;text-align:right;"><a href="${studioLiveUrl}" style="color:#8c6d46;font-weight:600;">${studioLiveUrl}</a></td></tr>
              <tr><td style="padding:6px 0;color:#78716c;">Studio Admin</td><td style="padding:6px 0;text-align:right;"><a href="${adminUrl}" style="color:#8c6d46;font-weight:600;">Open Admin Center</a></td></tr>
              <tr><td style="padding:6px 0;color:#78716c;">Visual Builder</td><td style="padding:6px 0;text-align:right;"><a href="${builderUrl}" style="color:#8c6d46;font-weight:600;">Edit Website Live</a></td></tr>
            </table>
          </div>
          <p>Enjoy growing your photography business with WeddingClicks. If you need any help setting up your domain or galleries, simply reply to this email.</p>
          <p style="margin-top:24px;color:#78716c;">Warm regards,<br/><strong style="color:#141210;">WeddingClicks Platform Team</strong></p>
        </div>
      </div>
    `;

    let welcomeEmailDriver = 'local_saved';
    if (process.env.RESEND_API_KEY) {
      try {
        const rRes = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            from: process.env.RESEND_FROM_EMAIL || 'WeddingClicks <noreply@weddingclicks.us>',
            to: [tenant.email],
            subject: welcomeSubject,
            text: welcomeText,
            html: welcomeHtml,
          }),
        });
        if (rRes.ok) welcomeEmailDriver = 'resend';
      } catch (_) {}
    } else if (process.env.WEB3FORMS_ACCESS_KEY) {
      try {
        await fetch('https://api.web3forms.com/submit', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            access_key: process.env.WEB3FORMS_ACCESS_KEY,
            subject: welcomeSubject,
            from_name: 'WeddingClicks Platform',
            replyto: tenant.email,
            message: welcomeText,
          }),
        });
        welcomeEmailDriver = 'web3forms';
      } catch (_) {}
    }
    await redisCmd('SET', `welcome-email:${cleanSlug}`, JSON.stringify({
      to: tenant.email,
      subject: welcomeSubject,
      text: welcomeText,
      driver: welcomeEmailDriver,
      sentAt: new Date().toISOString(),
    }));

    if (cleanPhone) {
      const waWelcome = `Welcome to *WeddingClicks*, ${tenant.studioName}! 🎉\n\nYour studio is now live:\n🌐 Website: ${studioLiveUrl}\n⚙️ Studio Admin: ${adminUrl}\n📦 Plan: ${chosen.name} (${chosen.limitGB} GB)\n\nNeed help? Reply anytime or visit weddingclicks.us.`;
      try { await sendWhatsApp(waWelcome, cleanPhone); } catch (_) {}
    }

    try {
      await notifyPlatformOwner(
        `New WeddingClicks Studio Signup: ${tenant.studioName}`,
        `🚀 *New Studio Signup on WeddingClicks!*\nStudio: ${tenant.studioName}\nSubdomain: ${cleanSlug}.weddingclicks.us\nEmail: ${tenant.email}\nWhatsApp: ${cleanPhone || 'Not provided'}\nPlan: ${chosen.name} (${chosen.limitGB} GB)`
      );
    } catch (_) {}

    const safeTenant = { ...tenant };
    delete safeTenant.passwordHash;
    return res.status(200).json({ ok: true, tenant: safeTenant, welcomeEmailDriver });
  }

  if (req.method === 'POST' && qAction === 'tenant_login') {
    const { slug, email, password } = body || {};
    const crypto = require('crypto');
    const hash = crypto.createHash('sha256').update(String(password || '')).digest('hex');
    const slugs = (await redisCmd('SMEMBERS', 'tenant-slugs')) || [];
    for (const s of slugs) {
      const raw = await redisCmd('GET', `tenant:${s}`);
      if (!raw) continue;
      const t = JSON.parse(raw);
      const matchId = (slug && t.slug === slug.toLowerCase()) || (email && t.email === email.toLowerCase());
      if (matchId && t.passwordHash === hash) {
        const safeTenant = { ...t };
        delete safeTenant.passwordHash;
        return res.status(200).json({ ok: true, tenant: safeTenant });
      }
    }
    return res.status(401).json({ error: 'Invalid studio email/slug or password.' });
  }

  if (req.method === 'POST' && qAction === 'tenant_forgot_password') {
    const idVal = String(body?.identifier || '').trim().toLowerCase();
    if (!idVal) return res.status(400).json({ error: 'Enter your studio email or subdomain.' });
    const slugs = (await redisCmd('SMEMBERS', 'tenant-slugs')) || [];
    let matched = null;
    for (const s of slugs) {
      const raw = await redisCmd('GET', `tenant:${s}`);
      if (!raw) continue;
      const t = JSON.parse(raw);
      if (t.slug === idVal || t.email === idVal) { matched = t; break; }
    }
    if (!matched) return res.status(404).json({ error: 'No studio found with that email or subdomain.' });
    const code = String(Math.floor(100000 + Math.random() * 900000));
    await redisCmd('SET', `pwreset:${matched.slug}`, JSON.stringify({ code, expiresAt: Date.now() + 15 * 60 * 1000 }));
    const mailSub = `WeddingClicks Password Reset Code: ${code}`;
    const mailBody = `Hi ${matched.studioName},\n\nYour 6-digit password reset verification code is: ${code}\n\nThis code expires in 15 minutes. If you did not request a reset, you can safely ignore this email.\n\n— WeddingClicks Platform`;
    let emailSent = false;
    try { emailSent = await sendPlatformEmail({ to: matched.email, subject: mailSub, text: mailBody }); } catch (_) {}
    return res.status(200).json({ ok: true, slug: matched.slug, maskedEmail: matched.email.replace(/(.{2}).*(@.*)/, '$1***$2'), emailSent });
  }

  if (req.method === 'POST' && qAction === 'tenant_reset_password') {
    const { slug, code, newPassword } = body || {};
    const cleanSlug = String(slug || '').trim().toLowerCase();
    if (!cleanSlug || !code || !newPassword || String(newPassword).length < 4) {
      return res.status(400).json({ error: 'Studio, 6-digit code, and new password (min 4 chars) are required.' });
    }
    const rawReset = await redisCmd('GET', `pwreset:${cleanSlug}`);
    if (!rawReset) return res.status(400).json({ error: 'Reset code expired or not requested.' });
    const rec = JSON.parse(rawReset);
    if (Date.now() > Number(rec.expiresAt || 0) || String(rec.code) !== String(code).trim()) {
      return res.status(400).json({ error: 'Invalid or expired reset code.' });
    }
    const rawT = await redisCmd('GET', `tenant:${cleanSlug}`);
    if (!rawT) return res.status(404).json({ error: 'Studio not found.' });
    const t = JSON.parse(rawT);
    const crypto = require('crypto');
    t.passwordHash = crypto.createHash('sha256').update(String(newPassword)).digest('hex');
    await redisCmd('SET', `tenant:${cleanSlug}`, JSON.stringify(t));
    await redisCmd('DEL', `pwreset:${cleanSlug}`);
    return res.status(200).json({ ok: true });
  }

  if (req.method === 'POST' && qAction === 'tenant_delete') {
    const cleanSlug = String(body?.slug || '').trim().toLowerCase();
    if (!cleanSlug || cleanSlug === 'nizar-studio') {
      return res.status(400).json({ error: 'Cannot delete default primary studio.' });
    }
    await redisCmd('SREM', 'tenant-slugs', cleanSlug);
    await redisCmd('DEL', `tenant:${cleanSlug}`);
    await redisCmd('DEL', `site_customizer:${cleanSlug}`);
    await redisCmd('DEL', `tenant_data:${cleanSlug}:site_packages`);
    await redisCmd('DEL', `tenant_data:${cleanSlug}:gallery`);
    return res.status(200).json({ ok: true, deleted: cleanSlug });
  }

  if (req.method === 'POST' && qAction === 'tenant_update_quota') {
    const { slug, limitGB, plan } = body || {};
    if (!slug) return res.status(400).json({ error: 'Missing slug' });
    const raw = await redisCmd('GET', `tenant:${slug.toLowerCase()}`);
    if (!raw) return res.status(404).json({ error: 'Tenant not found' });
    const t = JSON.parse(raw);

    const pkgMap = await getSaasPackages();
    let gb = Number(limitGB) || 0;
    let planLabel = '';
    if (plan && pkgMap[plan]) {
      gb = Number(pkgMap[plan].limitGB);
      t.plan = plan;
      planLabel = `${pkgMap[plan].name} (${gb} GB Partition)`;
    } else {
      gb = Math.max(1, Math.min(5000, gb || 10));
      planLabel = `${gb} GB Partition`;
    }

    const newBytes = gb * 1024 * 1024 * 1024;
    const TOTAL_POOL_BYTES = 5 * 1024 * 1024 * 1024 * 1024;
    const slugs = (await redisCmd('SMEMBERS', 'tenant-slugs')) || [];
    let otherAllocated = 0;
    for (const s of slugs) {
      if (s === t.slug) continue;
      const r = await redisCmd('GET', `tenant:${s}`);
      if (r) otherAllocated += Number(JSON.parse(r).storageLimitBytes || 0);
    }
    if (otherAllocated + newBytes > TOTAL_POOL_BYTES) {
      const leftGB = Math.max(0, Math.floor((TOTAL_POOL_BYTES - otherAllocated) / (1024 * 1024 * 1024)));
      return res.status(403).json({ error: `Exceeds 5 TB pool! Max available for this studio: ${leftGB} GB.` });
    }

    t.storageLimitBytes = newBytes;
    t.planLabel = planLabel;
    await redisCmd('SET', `tenant:${t.slug}`, JSON.stringify(t));
    try {
      await notifyPlatformOwner(
        `WeddingClicks Plan Upgrade: ${t.studioName} (${pkg.name})`,
        `💰 *SaaS Plan Upgrade!*\nStudio: ${t.studioName} (?studio=${t.slug})\nPlan: ${pkg.name} (RM ${pkg.priceRM}/mo)\nMethod: ${t.lastPaymentMethod}\nRef: ${t.lastPaymentRef}`
      );
    } catch (_) {}
    delete t.passwordHash;
    return res.status(200).json({ ok: true, tenant: t });
  }

  if (req.method === 'POST' && action === 'notify_whatsapp') {
    if (!message) return res.status(400).json({ error: 'Missing message parameter' });
    try {
      const sent = await sendWhatsApp(message);
      return res.status(200).json({ ok: sent });
    } catch (e) {
      return res.status(500).json({ error: e.message });
    }
  }

  const key = req.method === 'GET' ? req.query?.key : body?.key;
  if (!key) return res.status(400).json({ error: 'Missing config key parameter' });

  // Whitelist of allowed keys to prevent arbitrary reads/writes
  const allowedKeys = ['site_packages', 'site_discounts', 'booked_dates', 'studio_concepts', 'studio_schedule_config', 'whatsapp_settings', 'booking_statuses', 'studio_profile'];
  if (!allowedKeys.includes(key)) {
    return res.status(400).json({ error: 'Key not allowed' });
  }

  // Tenant isolation: scope Redis key per photographer studio if ?studio=<slug> or subdomain is active
  let studioSlug = (req.query?.studio || body?.studio || '').trim().toLowerCase();
  if (!studioSlug) {
    const rawHost = (req.headers.host || '').split(':')[0].toLowerCase().trim();
    if (rawHost) {
      const mapped = await redisCmd('GET', `domain:${rawHost}`);
      if (mapped) studioSlug = mapped;
      else {
        const parts = rawHost.split('.');
        if ((rawHost.endsWith('.localhost') && parts.length === 2) || (parts.length >= 3 && parts[0] !== 'www')) {
          const exists = await redisCmd('GET', `tenant:${parts[0]}`);
          if (exists) studioSlug = parts[0];
        }
      }
    }
  }
  const storageKey = (studioSlug && studioSlug !== 'nizar-studio') ? `tenant_data:${studioSlug}:${key}` : key;

  // GET — read value
  if (req.method === 'GET') {
    res.setHeader('Cache-Control', 'no-store');
    try {
      const r = await fetch(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(['GET', storageKey]),
      });
      const j = await r.json();
      const data = j.result ? JSON.parse(j.result) : null;
      
      // Return appropriate defaults if empty
      if (!data) {
        if (key === 'site_packages') return res.status(200).json([]);
        if (key === 'booked_dates') return res.status(200).json([]);
        if (key === 'studio_concepts') return res.status(200).json([]);
        if (key === 'studio_schedule_config') return res.status(200).json({
          startHour: 9,
          endHour: 18,
          durationMins: 20,
          bufferMins: 10,
          photographers: ['Nizar'],
          closedDay: 5,
          refPrefix: 'RAYA',
          depositAmount: 50
        });
        if (key === 'booking_statuses') return res.status(200).json({});
        if (key === 'site_discounts') return res.status(200).json({ pkg_discounts: {}, promo_codes: {}, combo_bundle_discount: 150 });
      }
      return res.status(200).json(data);
    } catch (e) {
      return res.status(200).json({ success: false, error: e.message, fallback: true });
    }
  }

  // POST — save value
  if (req.method === 'POST') {
    const { value } = body || {};
    if (value === undefined) return res.status(400).json({ error: 'Missing value' });
    try {
      const r = await fetch(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(['SET', storageKey, JSON.stringify(value)]),
      });
      const j = await r.json();
      if (j.error) throw new Error(j.error);
      return res.status(200).json({ ok: true });
    } catch (e) {
      return res.status(500).json({ error: e.message });
    }
  }

  return res.status(405).json({ error: 'Method not allowed' });
};

async function notifyPlatformOwner(subject, msg) {
  let ownerPhone = process.env.OWNER_WHATSAPP || process.env.PHOTOGRAPHER_PHONE || '';
  let fToken = process.env.FONNTE_TOKEN || '';
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (url && token) {
    try {
      const rf = await fetch(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(['GET', 'platform:fonnte']),
      });
      const jf = await rf.json();
      if (jf.result) {
        const fn = JSON.parse(jf.result);
        if (fn.testPhone) ownerPhone = fn.testPhone;
        if (fn.token) fToken = fn.token;
      }
    } catch (_) {}
  }
  if (ownerPhone) {
    await sendWhatsApp(msg, ownerPhone, fToken || undefined);
  }
  const ownerEmail = process.env.OWNER_EMAIL;
  if (ownerEmail) {
    try { await sendPlatformEmail({ to: ownerEmail, subject, text: msg.replace(/\*/g, '') }); } catch (_) {}
  }
}

async function sendWhatsApp(msg, targetPhone, overrideToken) {
  let phone = targetPhone || process.env.PHOTOGRAPHER_PHONE;
  let fonnteToken = overrideToken || process.env.FONNTE_TOKEN || '';
  let openwaUrl = process.env.OPENWA_API_URL;
  let openwaKey = process.env.OPENWA_API_KEY;
  let openwaSession = process.env.OPENWA_SESSION_ID || 'default';
  let callmebotKey = process.env.CALLMEBOT_API_KEY;

  // Try to load Fonnte & WhatsApp settings from Upstash Redis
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
        if (dbSettings.fonnteToken && !overrideToken) fonnteToken = dbSettings.fonnteToken;
        if (dbSettings.openwaUrl) openwaUrl = dbSettings.openwaUrl;
        if (dbSettings.openwaKey) openwaKey = dbSettings.openwaKey;
        if (dbSettings.openwaSession) openwaSession = dbSettings.openwaSession;
        if (dbSettings.callmebotKey) callmebotKey = dbSettings.callmebotKey;
      }
    } catch (e) {
      console.warn("Failed to load whatsapp_settings from Redis:", e.message);
    }
  }

  if (!phone) {
    console.warn("Target WhatsApp phone not set");
    return false;
  }

  // --- Primary: Fonnte Cloud WhatsApp API ---
  if (fonnteToken) {
    try {
      let cleanTarget = String(phone).replace(/[^0-9]/g, '');
      if (cleanTarget.startsWith('0')) cleanTarget = '60' + cleanTarget.slice(1);
      const fr = await fetch('https://api.fonnte.com/send', {
        method: 'POST',
        headers: {
          Authorization: fonnteToken,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ target: cleanTarget, message: msg, countryCode: '60' })
      });
      const fj = await fr.json().catch(() => ({}));
      if (fr.ok && fj.status !== false) {
        console.log("WhatsApp message sent successfully via Fonnte");
        return true;
      }
      console.error("Fonnte send error:", fj);
    } catch (e) {
      console.error("Fonnte request error:", e.message);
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
      if (r.ok) {
        console.log("WhatsApp message sent successfully via OpenWA");
        return true;
      } else {
        const txt = await r.text();
        console.error("OpenWA returned error status:", r.status, txt);
      }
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
      if (r.ok) {
        console.log("WhatsApp message sent successfully via CallMeBot");
        return true;
      }
    } catch (e) {
      console.error("CallMeBot send error:", e.message);
    }
  }

  console.warn("No WhatsApp provider (OpenWA or CallMeBot) succeeded or was configured");
  return false;
}
