// api/payment-reminders.js — Vercel Cron Function
// Runs daily at 9:00 AM MYT (1:00 AM UTC)
// Sends payment reminders 7 days & 1 day before event, cancellation if unpaid on event day.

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

async function sendEmail(to, subject, message) {
  const web3Key = process.env.WEB3FORMS_KEY || '6be870cf-b9ec-42bd-a26f-8d5f09087bf3';
  if (!web3Key) return;
  try {
    await fetch('https://api.web3forms.com/submit', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        access_key: web3Key,
        to, subject, message,
        from_name: 'Nizar Naseer Studio',
      }),
    });
  } catch (e) {
    console.warn('sendEmail error:', e.message);
  }
}

async function sendWhatsApp(phone, msg) {
  let fonnteToken = process.env.FONNTE_TOKEN || '';
  let openwaUrl = process.env.OPENWA_API_URL;
  let openwaKey = process.env.OPENWA_API_KEY;
  let openwaSession = process.env.OPENWA_SESSION_ID || 'default';
  let callmebotKey = process.env.CALLMEBOT_API_KEY;

  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (url && token && !fonnteToken) {
    try {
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
    } catch {}
  }

  if (fonnteToken && phone) {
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
    } catch {}
  }

  if (openwaUrl && openwaKey) {
    try {
      const chatId = phone.includes('@') ? phone : `${phone}@c.us`;
      const endpoint = `${openwaUrl.replace(/\/$/, '')}/api/sessions/${openwaSession}/messages/send-text`;
      await fetch(endpoint, {
        method: 'POST',
        headers: { 'X-API-Key': openwaKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({ chatId, text: msg })
      });
      return true;
    } catch {}
  }
  if (callmebotKey) {
    try {
      const clean = phone.replace(/[^0-9]/g, '');
      await fetch(`https://api.callmebot.com/whatsapp.php?phone=${clean}&text=${encodeURIComponent(msg)}&apikey=${callmebotKey}`);
      return true;
    } catch {}
  }
  return false;
}

module.exports = async (req, res) => {
  const siteUrl           = process.env.SITE_URL || 'https://weddingclicks.us';
  const photographerEmail = process.env.PHOTOGRAPHER_EMAIL || 'muhd.nizar1999@gmail.com';
  const photographerPhone = process.env.PHOTOGRAPHER_PHONE || '601118736810';

  // Read query params for testing:
  // e.g. /api/payment-reminders?test=1&minutes=1 (or targetRef=WC-xxxx)
  const isTestMode = req.query?.test === '1' || req.query?.mode === 'test' || req.query?.minutes !== undefined;
  const testWindowMinutes = parseInt(req.query?.minutes, 10) || 2; // Default: remind if booked/due within 2 minutes for testing
  const targetRef = req.query?.ref;

  const now = new Date();
  const today = new Date();
  today.setHours(0, 0, 0, 0);

  try {
    const ids = await redis('SMEMBERS', 'booking-ids');
    let sent = 0;
    const log = [];
    const dispatchedList = [];

    if (ids && ids.length > 0) {
    for (const id of ids) {
      if (targetRef && id !== targetRef) continue;

      const raw = await redis('GET', `booking:${id}`);
      if (!raw) continue;
      const b = JSON.parse(raw);

      // Skip already fully paid or cancelled bookings
      if (b.paymentStatus === 'full_paid' || b.paymentStatus === 'cancelled') continue;

      // Calculate time difference
      const evtDate = new Date(b.eventDate);
      evtDate.setHours(0, 0, 0, 0);
      const daysUntil = Math.round((evtDate - today) / (1000 * 60 * 60 * 24));

      // Minute-based test calculation:
      const bookedTime = new Date(b.storedAt || b.bookedAt || now).getTime();
      const minutesSinceBooking = Math.max(0, Math.floor((now.getTime() - bookedTime) / (1000 * 60)));

      // In test mode: trigger reminder if minutesSinceBooking >= testWindowMinutes OR if explicitly forced
      const triggerTestReminder = isTestMode && (!b.reminderTestSent || targetRef === id);

      const firstName  = (b.couple || b.clientName || '').split(' ')[0].split('&')[0].trim() || 'Client';
      const displayName = b.couple || b.clientName || 'Client';
      const balance    = b.balance || (b.totalAmount - b.depositAmount) || 0;
      const balanceStr = `RM ${balance.toLocaleString()}`;
      const isDepositPending = (b.paymentStatus === 'deposit_pending');
      const depositAmt = b.depositAmount || 100;

      // ── TEST MODE (MINUTES-BASED) REMINDER ──────────────────────────────
      if (triggerTestReminder) {
        const testSub = isDepositPending
          ? `⏰ [Payment Reminder] Deposit Payment Required — ${b.packageName} (${b.bookingId})`
          : `⚡ [Payment Reminder] Balance Payment Due — ${b.packageName} (${b.bookingId})`;

        const payUrl = `${siteUrl}/invoice?type=invoice&ref=${encodeURIComponent(b.bookingId)}&pay=balance`;

        const testMsg = isDepositPending
          ? `Assalamualaikum ${firstName},\n\n[REMINDER: Deposit Payment Pending]\nYour booking deposit of RM ${depositAmt} for ${b.packageName} is required to secure your date.\n\n📋 Booking Ref : ${b.bookingId}\n📦 Package     : ${b.packageName}\n📅 Event Date  : ${b.eventDate}\n💳 Deposit Due : RM ${depositAmt}\n\n👉 Pay Deposit Online:\n${payUrl}\n\nPlease complete your deposit to lock in your slot.\nWhatsApp: +${photographerPhone}\nWebsite: ${siteUrl}`
          : `Assalamualaikum ${firstName},\n\n[REMINDER: Balance Payment Due]\nGentle reminder that your remaining balance payment of ${balanceStr} for ${b.packageName} is due.\n\n📋 Booking Ref : ${b.bookingId}\n📦 Package     : ${b.packageName}\n📅 Event Date  : ${b.eventDate}\n💰 Total Price : RM ${(b.totalAmount||0).toLocaleString()}\n💳 Deposit Paid: RM ${depositAmt.toLocaleString()}\n📊 Balance Due : ${balanceStr}\n\n👉 Pay Remaining Balance Online:\n${payUrl}\n\nPlease complete payment to finalize your session.\nWhatsApp: +${photographerPhone}\nWebsite: ${siteUrl}`;

        // Send email to client AND photographer copy
        await sendEmail(b.clientEmail, testSub, testMsg);
        if (photographerEmail && photographerEmail !== b.clientEmail) {
          await sendEmail(photographerEmail, `[COPY] ${testSub}`, testMsg);
        }

        // WhatsApp message
        const clientWa = isDepositPending
          ? `⏰ *Deposit Payment Reminder*\n━━━━━━━━━━━━━━\nAssalamualaikum ${firstName}! Gentle reminder that your deposit of *RM ${depositAmt}* for *${b.packageName}* is pending to confirm your slot.\n\nRef: ${b.bookingId}\nDate: ${b.eventDate}\nTotal: RM ${(b.totalAmount||0).toLocaleString()}\nDeposit Due: RM ${depositAmt}\n\n👉 Pay Online:\n${payUrl}\n\nThank you! — Nizar Naseer Studio`
          : `⚡ *Balance Payment Reminder*\n━━━━━━━━━━━━━━\nAssalamualaikum ${firstName}! Gentle reminder that your balance payment of *${balanceStr}* for *${b.packageName}* is due.\n\nRef: ${b.bookingId}\nDate: ${b.eventDate}\nTotal Price: RM ${(b.totalAmount||0).toLocaleString()}\nDeposit Paid: RM ${depositAmt.toLocaleString()}\nBalance Due: *${balanceStr}*\n\n👉 Pay Balance Online:\n${payUrl}\n\nThank you! — Nizar Naseer Studio`;

        if (b.clientPhone) {
          await sendWhatsApp(b.clientPhone, clientWa);
        }
        await sendWhatsApp(photographerPhone, `🔔 *Sent ${testWindowMinutes}m Test Reminder*\nRef: ${b.bookingId}\nClient: ${displayName} (${b.clientPhone})\n${isDepositPending ? `Deposit: RM ${depositAmt}` : `Balance: ${balanceStr}`}`);

        b.reminderTestSent = true;
        b.lastReminderAt = new Date().toISOString();
        await redis('SET', `booking:${id}`, JSON.stringify(b));
        log.push(`[TEST] ${testWindowMinutes}-min reminder → ${b.clientEmail} & WA ${b.clientPhone}`);
        
        dispatchedList.push({
          ref: b.bookingId,
          clientName: displayName,
          clientPhone: b.clientPhone,
          clientEmail: b.clientEmail,
          type: isDepositPending ? 'deposit_reminder' : 'balance_reminder',
          amount: isDepositPending ? `RM ${depositAmt}` : balanceStr,
          subject: testSub,
          message: testMsg,
          waMsg: clientWa,
          waUrl: `https://wa.me/${(b.clientPhone||'').replace(/[^0-9]/g,'')}?text=${encodeURIComponent(clientWa)}`,
          photographerWaUrl: `https://wa.me/${photographerPhone}?text=${encodeURIComponent(clientWa)}`
        });

        sent++;
        continue;
      }

      // ── 7 DAYS BEFORE: Full payment request ──────────────────────────────
      if (daysUntil === 7 && !b.reminder7Sent) {
        const payUrl = `${siteUrl}/invoice?type=invoice&ref=${encodeURIComponent(b.bookingId)}&pay=balance`;
        const subject7 = `⏰ 7 Days Until Your Event — Balance Payment Due (${b.bookingId})`;
        const msg7 =
`Assalamualaikum ${firstName},

We hope you are well and excited for your upcoming event! 🌟

This is a gentle reminder that your balance payment for your Nizar Naseer Studio booking is due.

📋 Booking Reference   : ${b.bookingId}
📦 Package             : ${b.packageName}
📅 Event Date          : ${b.eventDate}
📍 Location            : ${b.location || 'As discussed'}

💰 Total Package Price : RM ${(b.totalAmount || 0).toLocaleString()}
💳 Deposit Verified    : RM ${(b.depositAmount || 0).toLocaleString()}
📊 Remaining Balance   : ${balanceStr}

👉 Pay Remaining Balance Online Securely:
${payUrl}

You can pay instantly via FPX Online Banking, DuitNow QR, or Credit/Debit Card. An official Tax Receipt will be generated and emailed immediately.

Or transfer directly:
Bank    : ${process.env.BANK_NAME || 'Maybank'}
Account : ${process.env.BANK_ACCOUNT || '158172900000'}
Name    : Nizar Naseer

If you have any questions, please don't hesitate to reach out.

Thank you for choosing Nizar Naseer Studio. We look forward to capturing your special day! 📷

Warm regards,
Nizar Naseer
weddingclicks.us`;

        await sendEmail(b.clientEmail, subject7, msg7);

        // Notify photographer with WA deep-link
        const waMsg7 =
          `⏰ *Balance Payment Reminder Sent*\n━━━━━━━━━━━━━━\n` +
          `👤 Client : ${displayName}\n📦 Package: ${b.packageName}\n📅 Event  : ${b.eventDate}\n💰 Balance: ${balanceStr}\n\n` +
          `✉️ Email reminder auto-sent to ${b.clientEmail}\n\n` +
          `Tap to also send via WA:\nhttps://wa.me/${formatWaDigits(b.clientPhone)}?text=${encodeURIComponent(`Assalamualaikum ${firstName}! 🌟 Gentle reminder that your balance payment of ${balanceStr} for ${b.packageName} (Total: RM ${(b.totalAmount||0).toLocaleString()}, Deposit: RM ${(b.depositAmount||0).toLocaleString()}) is due.\n\n👉 Pay securely online:\n${payUrl}\n\nThank you! 🙏 — Nizar Naseer Studio`)}`;

        await sendEmail(photographerEmail, `⏰ [7 DAYS] Balance reminder sent — ${displayName}`, waMsg7);

        b.reminder7Sent = true;
        await redis('SET', `booking:${id}`, JSON.stringify(b));
        log.push(`7-day reminder → ${b.clientEmail}`);
        sent++;
      }

      // ── 1 DAY BEFORE: Last chance ────────────────────────────────────────
      else if (daysUntil === 1 && !b.reminder1Sent) {
        const payUrl = `${siteUrl}/invoice?type=invoice&ref=${encodeURIComponent(b.bookingId)}&pay=balance`;
        const subject1 = `🚨 LAST CHANCE — Balance Payment Due Tomorrow (${b.bookingId})`;
        const msg1 =
`Assalamualaikum ${firstName},

⚠️ This is your FINAL reminder — your event is TOMORROW and your balance payment has not been received.

📋 Booking Reference   : ${b.bookingId}
📦 Package             : ${b.packageName}
📅 Event Date          : ${b.eventDate} (TOMORROW)

💰 Total Package Price : RM ${(b.totalAmount || 0).toLocaleString()}
💳 Deposit Verified    : RM ${(b.depositAmount || 0).toLocaleString()}
📊 Balance Due         : ${balanceStr}

👉 Pay Remaining Balance Online Now:
${payUrl}

Please complete your payment immediately to confirm your booking and avoid cancellation.

Bank    : ${process.env.BANK_NAME || 'Maybank'}
Account : ${process.env.BANK_ACCOUNT || '158172900000'}
Name    : Nizar Naseer

After payment, please send proof via WhatsApp to +${photographerPhone} urgently.

Thank you,
Nizar Naseer Studio
weddingclicks.us`;

        await sendEmail(b.clientEmail, subject1, msg1);

        const waMsg1 =
          `🚨 *LAST CHANCE — Tomorrow's Event*\n━━━━━━━━━━━━━━\n` +
          `👤 Client : ${displayName}\n📦 Package: ${b.packageName}\n📅 Event  : ${b.eventDate} (TOMORROW)\n💰 Balance: ${balanceStr}\n\n` +
          `✉️ Last-chance email sent to ${b.clientEmail}\n\n` +
          `Send WA now:\nhttps://wa.me/${formatWaDigits(b.clientPhone)}?text=${encodeURIComponent(`🚨 Assalamualaikum ${firstName}! URGENT — your event is TOMORROW and your balance of ${balanceStr} has not been received (Total: RM ${(b.totalAmount||0).toLocaleString()}, Deposit: RM ${(b.depositAmount||0).toLocaleString()}).\n\n👉 Pay online now:\n${payUrl}\n\nThank you! — Nizar Naseer Studio`)}`;

        await sendEmail(photographerEmail, `🚨 [1 DAY] Last chance — ${displayName}`, waMsg1);

        b.reminder1Sent = true;
        await redis('SET', `booking:${id}`, JSON.stringify(b));
        log.push(`1-day reminder → ${b.clientEmail}`);
        sent++;
      }

      // ── EVENT DAY (daysUntil === 0): Cancel if unpaid ────────────────────
      else if (daysUntil === 0 && !b.cancelSent) {
        const subjectC = `❌ Booking Cancelled — Unpaid Balance (${b.bookingId})`;
        const msgC =
`Assalamualaikum ${firstName},

We regret to inform you that your booking with Nizar Naseer Studio has been CANCELLED due to non-payment of the balance amount.

📋 Booking Reference : ${b.bookingId}
📦 Package           : ${b.packageName}
📅 Event Date        : ${b.eventDate}
💰 Outstanding       : ${balanceStr}

Despite our reminders, the balance payment was not received. As a result, we are unable to proceed with your booking.

We are sorry for any inconvenience this may cause. If you believe this is an error or would like to discuss, please contact us immediately via WhatsApp at +${photographerPhone}.

Nizar Naseer Studio
weddingclicks.us`;

        await sendEmail(b.clientEmail, subjectC, msgC);

        const waMsgC =
          `❌ *BOOKING CANCELLED — Unpaid*\n━━━━━━━━━━━━━━\n` +
          `👤 Client : ${displayName}\n📦 Package: ${b.packageName}\n📅 Event  : ${b.eventDate} (TODAY)\n💰 Balance: ${balanceStr}\n\n` +
          `Cancellation email sent to ${b.clientEmail}.\n\n` +
          `If paid manually, mark as paid:\n${siteUrl}/api/store-booking?ref=${b.bookingId}&action=full_paid\n\n` +
          `WA client:\nhttps://wa.me/${formatWaDigits(b.clientPhone)}?text=${encodeURIComponent(`Assalamualaikum ${firstName}, unfortunately your booking (${b.bookingId}) has been cancelled due to non-payment of the balance ${balanceStr}. Please contact us if you have any questions. — Nizar Naseer Studio`)}`;

        await sendEmail(photographerEmail, `❌ [CANCELLED] ${displayName} — unpaid balance`, waMsgC);

        b.cancelSent    = true;
        b.paymentStatus = 'cancelled';
        await redis('SET', `booking:${id}`, JSON.stringify(b));
        log.push(`Cancellation → ${b.clientEmail}`);
        sent++;
      }
    }
    }

    // ── CLIENT GALLERY EXPIRY REMINDERS (7 days & 2 days before) + AUTO-CLEANUP ──
    const isGalleryTest = req.query?.test_gallery === '1';
    const targetGalId   = (req.query?.id || '').trim().toUpperCase();
    const galleryIds    = await redis('SMEMBERS', 'client-gallery-ids');

    if (galleryIds && galleryIds.length > 0) {
      for (const gid of galleryIds) {
        if (isGalleryTest && targetGalId && gid !== targetGalId) continue;
        const rawG = await redis('GET', `client-gallery:${gid}`);
        if (!rawG) continue;
        const g = JSON.parse(rawG);
        if (g.neverExpire || !g.clientEmail || !g.expiresAt) continue;

        const expiresMs = new Date(g.expiresAt).getTime();
        const daysLeft  = Math.ceil((expiresMs - now.getTime()) / 86400000);
        const masterUrl = `${siteUrl}/client-gallery?id=${encodeURIComponent(g.id)}&key=${encodeURIComponent(g.masterKey)}`;
        const expStr    = new Date(g.expiresAt).toLocaleDateString('en-MY', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });

        // Test trigger OR 7-day reminder (7 days or fewer, > 2 days)
        if ((isGalleryTest && (!targetGalId || gid === targetGalId)) || (daysLeft <= 7 && daysLeft > 2 && !g.reminder7Sent)) {
          const sub7 = `⏰ Reminder: ${Math.max(1, daysLeft)} Days Left to Download Your Wedding Photos — ${g.coupleName}`;
          const msg7 =
            `Assalamualaikum ${g.coupleName},\n\n` +
            `This is a gentle reminder from Nizar Naseer Studio that your private wedding gallery (${(g.photos || []).length} photos) will expire in ${Math.max(1, daysLeft)} day(s) on ${expStr}.\n\n` +
            `👉 Open & Download Your Photos Now:\n${masterUrl}\n\n` +
            `Please make sure you download your favorite images (or share your Family Link) before the 1-month access window closes.\n\n` +
            `Thank you! — Nizar Naseer Studio\n${siteUrl}`;

          await sendEmail(g.clientEmail, sub7, msg7);
          if (photographerEmail && photographerEmail !== g.clientEmail) {
            await sendEmail(photographerEmail, `[GALLERY 7-DAY REMINDER] ${g.coupleName}`, `Sent to: ${g.clientEmail}\nLink: ${masterUrl}\n\n` + msg7);
          }

          if (!isGalleryTest) {
            g.reminder7Sent = true;
            await redis('SET', `client-gallery:${gid}`, JSON.stringify(g));
          }
          log.push(`Gallery 7-day reminder → ${g.clientEmail} (${g.id})`);
          sent++;
        }

        // 2-day final reminder
        if (!isGalleryTest && daysLeft <= 2 && daysLeft > 0 && !g.reminder2Sent) {
          const sub2 = `🚨 FINAL REMINDER: Only ${daysLeft} Day(s) Left! — ${g.coupleName} Wedding Gallery`;
          const msg2 =
            `Assalamualaikum ${g.coupleName},\n\n` +
            `⚠️ URGENT: Your wedding gallery access expires in just ${daysLeft} day(s) on ${expStr}!\n\n` +
            `After this date, the link will lock and the photos will be automatically removed from our servers to free up space.\n\n` +
            `👉 Download All Your Photos Now:\n${masterUrl}\n\n` +
            `Thank you! — Nizar Naseer Studio\n${siteUrl}`;

          await sendEmail(g.clientEmail, sub2, msg2);
          if (photographerEmail && photographerEmail !== g.clientEmail) {
            await sendEmail(photographerEmail, `[GALLERY 2-DAY FINAL] ${g.coupleName}`, `Sent to: ${g.clientEmail}\nLink: ${masterUrl}\n\n` + msg2);
          }

          g.reminder2Sent = true;
          await redis('SET', `client-gallery:${gid}`, JSON.stringify(g));
          log.push(`Gallery 2-day final reminder → ${g.clientEmail} (${g.id})`);
          sent++;
        }

        // Auto-cleanup Cloudinary storage 1 day after expiry
        if (!isGalleryTest && daysLeft <= -1 && !g.cleanedUp) {
          const cldName   = process.env.CLOUDINARY_CLOUD_NAME;
          const cldKey    = process.env.CLOUDINARY_API_KEY;
          const cldSecret = process.env.CLOUDINARY_API_SECRET;
          const publicIds = (g.photos || []).map(p => p.publicId).filter(Boolean);

          if (cldName && cldKey && cldSecret && publicIds.length > 0) {
            const auth = Buffer.from(`${cldKey}:${cldSecret}`).toString('base64');
            for (let i = 0; i < publicIds.length; i += 50) {
              const chunk = publicIds.slice(i, i + 50);
              const qs = chunk.map(pid => `public_ids[]=${encodeURIComponent(pid)}`).join('&');
              await fetch(
                `https://api.cloudinary.com/v1_1/${cldName}/resources/image/upload?${qs}`,
                { method: 'DELETE', headers: { 'Authorization': `Basic ${auth}` } }
              ).catch(() => {});
            }
          }
          g.cleanedUp = true;
          g.photos = [];
          await redis('SET', `client-gallery:${gid}`, JSON.stringify(g));
          log.push(`Gallery auto-cleaned storage → ${g.id}`);
        }
      }
    }

    return res.status(200).json({ ok: true, sent, log, dispatchedList });
  } catch (err) {
    console.error('[payment-reminders] Error:', err.message);
    return res.status(500).json({ error: err.message });
  }
};
