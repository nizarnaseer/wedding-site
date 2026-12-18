// api/reviews.js — GET=load all, POST=delete one (merged from get-reviews + delete-review)
// Saves 1 serverless function slot on Vercel Hobby plan

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Content-Type': 'application/json',
};

const STARTER_REVIEWS = [
  { id:'s1', stars:5, name:'Farhana & Aidil',  pkg:'Nikah / Sanding Package',  text:'"Nizar captured our nikah so beautifully. Every shot felt natural, not posed. We still cry looking at the photos. Best decision we made."' },
  { id:'s2', stars:5, name:'Siti Norzahra',    pkg:'Studio Raya Session',       text:'"Professional, patient, and so creative. Our family raya studio session was so fun. The kids loved it and the photos turned out amazing!"' },
  { id:'s3', stars:5, name:'Azri & Maisarah',  pkg:'Full Day Wedding Package',  text:'"From the booking process to delivery — everything was smooth. Got our full gallery in 3 weeks. Highly recommend to all couples!"' },
];

async function redis(...args) {
  const url   = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (!url || !token) return null;
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify(args),
  });
  const j = await r.json();
  return j.result;
}

module.exports = async (req, res) => {
  Object.entries(CORS).forEach(([k, v]) => res.setHeader(k, v));
  if (req.method === 'OPTIONS') return res.status(200).end();

  // GET — load all reviews (optionally filtered by ?studio=<slug>, ?includeHidden=1 for Admin)
  if (req.method === 'GET') {
    const studioFilter = (req.query?.studio || '').trim().toLowerCase();
    const includeHidden = req.query?.includeHidden === '1';
    const hiddenKey = `hidden-reviews:${studioFilter || 'nizar-studio'}`;
    try {
      const hiddenIds = new Set((await redis('SMEMBERS', hiddenKey)) || []);
      const ids = await redis('SMEMBERS', 'review-ids');
      const starterList = (studioFilter && studioFilter !== 'nizar-studio') ? [] : STARTER_REVIEWS;

      let reviews = [];
      if (ids && ids.length > 0) {
        const url   = process.env.UPSTASH_REDIS_REST_URL;
        const token = process.env.UPSTASH_REDIS_REST_TOKEN;
        const pipeline = ids.map(id => ['GET', `review:${id}`]);
        const r = await fetch(`${url}/pipeline`, {
          method: 'POST',
          headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(pipeline),
        });
        const results = await r.json();
        const allReviews = results
          .map(x => { try { return JSON.parse(x.result); } catch { return null; } })
          .filter(Boolean)
          .sort((a, b) => new Date(b.date) - new Date(a.date));

        reviews = studioFilter
          ? allReviews.filter(rv => (rv.studioSlug || 'nizar-studio').toLowerCase() === studioFilter)
          : allReviews;
      }

      const finalBase = reviews.length ? reviews : starterList;
      const mapped = finalBase
        .map(rv => ({ ...rv, hidden: !!rv.hidden || hiddenIds.has(rv.id) }))
        .filter(rv => includeHidden ? true : !rv.hidden);

      return res.status(200).json({ reviews: mapped });
    } catch (err) {
      return res.status(200).json({ reviews: (studioFilter && studioFilter !== 'nizar-studio') ? [] : STARTER_REVIEWS });
    }
  }

  // POST — delete or toggle_hide a review
  if (req.method === 'POST') {
    const { action, id, studioSlug } = req.body || {};
    if (action === 'toggle_hide') {
      if (!id) return res.status(400).json({ error: 'Missing id' });
      const hiddenKey = `hidden-reviews:${(studioSlug || 'nizar-studio').trim().toLowerCase()}`;
      try {
        const hiddenIds = new Set((await redis('SMEMBERS', hiddenKey)) || []);
        const willHide = !hiddenIds.has(id);
        await redis(willHide ? 'SADD' : 'SREM', hiddenKey, id);
        const raw = await redis('GET', `review:${id}`);
        if (raw) {
          const rv = JSON.parse(raw);
          rv.hidden = willHide;
          await redis('SET', `review:${id}`, JSON.stringify(rv));
        }
        return res.status(200).json({ ok: true, hidden: willHide });
      } catch (err) {
        return res.status(500).json({ error: err.message });
      }
    }
    if (action === 'delete') {
      if (!id) return res.status(400).json({ error: 'Missing id' });
      try {
        await redis('DEL', `review:${id}`);
        await redis('SREM', 'review-ids', id);
        return res.status(200).json({ ok: true });
      } catch (err) {
        return res.status(500).json({ error: err.message });
      }
    }
    return res.status(400).json({ error: 'Unknown action' });
  }

  return res.status(405).json({ error: 'Method not allowed' });
};
