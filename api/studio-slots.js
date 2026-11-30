// Rate limiting: max 40 requests per minute per IP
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
  return record.count > 40;
}

// api/studio-slots.js — GET (read slots) and POST (book/update/manage Studio Concept slots) via Upstash Redis
module.exports = async (req, res) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') return res.status(200).end();

  if (isRateLimited(req)) {
    return res.status(429).json({ error: 'Too many requests. Please try again in a minute.' });
  }

  const url   = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;

  const redisCmd = async (cmdArray) => {
    const r = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(cmdArray),
    });
    return r.json();
  };

  // GET — return all booked Studio Concept slots
  if (req.method === 'GET') {
    res.setHeader('Cache-Control', 'no-store');
    if (!url || !token) return res.status(200).json({ slots: [] });
    try {
      const j = await redisCmd(['GET', 'studio_slots']);
      const slots = j.result ? JSON.parse(j.result) : [];
      return res.status(200).json({ slots });
    } catch {
      return res.status(200).json({ slots: [] });
    }
  }

  // POST — book a slot, update a single slot, or save full list
  if (req.method === 'POST') {
    if (!url || !token) return res.status(500).json({ error: 'Upstash not configured' });

    let body = req.body;
    if (typeof body === 'string') {
      try { body = JSON.parse(body); } catch {}
    }
    const {
      action, slots, key, updates,
      date, time, concept, ref, refPrefix,
      name, phone, email, pax, notes,
      photographer, status, shootStatus,
      startTime24, endTime24, bufferUntil, durationMins, bufferMins
    } = body || {};

    // 1. Support saving full slots array (for deletions / cancellations)
    if (action === 'save_all' && Array.isArray(slots)) {
      try {
        await redisCmd(['SET', 'studio_slots', JSON.stringify(slots)]);
        return res.status(200).json({ ok: true });
      } catch (err) {
        return res.status(500).json({ error: err.message });
      }
    }

    // 2. Support updating a single slot's status, photographer, or notes
    if (action === 'update_slot' && key && updates && typeof updates === 'object') {
      try {
        const getJson = await redisCmd(['GET', 'studio_slots']);
        const slotsList = getJson.result ? JSON.parse(getJson.result) : [];
        const idx = slotsList.findIndex(s => s.key === key);
        if (idx === -1) return res.status(404).json({ error: 'Slot not found' });

        const allowedFields = [
          'status', 'shootStatus', 'photographer', 'notes',
          'phone', 'email', 'pax', 'name', 'paidBalance',
          'startTime24', 'endTime24', 'bufferUntil', 'durationMins', 'bufferMins'
        ];
        allowedFields.forEach(f => {
          if (updates[f] !== undefined) slotsList[idx][f] = updates[f];
        });
        slotsList[idx].updatedAt = new Date().toISOString();

        await redisCmd(['SET', 'studio_slots', JSON.stringify(slotsList)]);
        return res.status(200).json({ ok: true, slot: slotsList[idx] });
      } catch (err) {
        return res.status(500).json({ error: err.message });
      }
    }

    // 3. Create new Studio Concept slot booking
    if (!date || !time || !concept) return res.status(400).json({ error: 'Missing date, time or concept' });
    const slotKey = `${date}|${time}|${concept}`;
    try {
      const getJson = await redisCmd(['GET', 'studio_slots']);
      const slotsList = getJson.result ? JSON.parse(getJson.result) : [];
      const taken = slotsList.find(s => s.key === slotKey);
      if (taken) {
        return res.status(409).json({ error: 'Slot already booked', takenBy: taken.name || 'Another client' });
      }

      // Generate clean sequential Raya booking ID (e.g. RAYA-0001)
      const prefix = (refPrefix || 'RAYA').toUpperCase().replace(/[^A-Z0-9]/g, '') || 'RAYA';
      let finalRef = ref;
      if (!finalRef || !new RegExp(`^${prefix}-\\d{4,}$`).test(finalRef)) {
        let maxExisting = 0;
        const rx = new RegExp(`^${prefix}-(\\d+)$`);
        slotsList.forEach(s => {
          const m = (s.ref || '').match(rx);
          if (m) maxExisting = Math.max(maxExisting, parseInt(m[1], 10));
        });
        let counterVal = maxExisting + 1;
        try {
          const incrJson = await redisCmd(['INCR', 'studio_ref_counter']);
          const incrNum = parseInt(incrJson.result, 10) || 1;
          counterVal = Math.max(incrNum, maxExisting + 1);
          if (counterVal > incrNum) {
            await redisCmd(['SET', 'studio_ref_counter', String(counterVal)]);
          }
        } catch {}
        finalRef = `${prefix}-${String(counterVal).padStart(4, '0')}`;
      }

      const newRecord = {
        key: slotKey,
        date,
        time,
        concept,
        ref: finalRef,
        name: name || '',
        phone: phone || '',
        email: email || '',
        pax: pax || '',
        notes: notes || '',
        photographer: photographer || 'Nizar',
        status: status || 'Pending',          // Pending | Confirmed
        shootStatus: shootStatus || 'Upcoming', // Upcoming | Arrived | Completed
        startTime24: startTime24 || '',
        endTime24: endTime24 || '',
        bufferUntil: bufferUntil || '',
        durationMins: Number(durationMins) || 20,
        bufferMins: Number(bufferMins) || 10,
        bookedAt: new Date().toISOString(),
      };

      slotsList.push(newRecord);
      await redisCmd(['SET', 'studio_slots', JSON.stringify(slotsList)]);
      return res.status(200).json({ ok: true, slot: slotKey, ref: finalRef, record: newRecord });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  }

  return res.status(405).json({ error: 'Method not allowed' });
};
