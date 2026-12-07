// Logic gửi tin dùng chung cho /api/telegram (từ app) và /api/telegram-hook (từ database).
// Mỗi sự kiện (vào ca / sạc điện / kết thúc ca) gửi qua một hoặc nhiều KÊNH: Telegram và/hoặc GTalk, theo cài đặt (settings.modes).
import { buildMessage, PHOTO_ORDER, sendToTelegram } from './_telegram.js';
import { DOC_KEYS, gtalkEnv, sendToGtalk } from './_gtalk.js';

export const EVENTS = ['checkin', 'refuel', 'checkout'];
export const CHAT_KEY = { checkin: 'checkin_chat', refuel: 'refuel_chat', checkout: 'checkout_chat' };

export async function getSettings(admin) {
  const { data } = await admin.from('app_settings').select('value').eq('key', 'telegram').maybeSingle();
  return data?.value ?? {};
}

/** Danh sách kênh của một sự kiện theo cài đặt: 'telegram' (mặc định) | 'gtalk' | 'both'. */
export function channelsFor(settings, event) {
  const m = settings.modes?.[event] ?? 'telegram';
  return m === 'gtalk' ? ['gtalk'] : m === 'both' ? ['telegram', 'gtalk'] : ['telegram'];
}
/** Kênh + chủ đề (subject) GTalk của một sự kiện: ghi đè theo sự kiện, không có thì dùng kênh mặc định. */
export function gtalkTarget(settings, event) {
  const g = settings.gtalk ?? {};
  return { channelId: String(g[`${event}_channel`] || g.channel || '').trim(), subjectId: Number(g[`${event}_subject`] ?? g.subject) || 0 };
}

// Cột `channel` của telegram_log có từ migration 021. Chưa chạy migration thì Telegram vẫn gửi bình thường, còn GTalk báo cần chạy migration.
let colCache = { at: 0, ok: false };
async function hasChannelCol(admin) {
  if (colCache.admin === admin && Date.now() - colCache.at < 60_000) return colCache.ok;
  const { error } = await admin.from('telegram_log').select('channel').limit(1);
  colCache = { admin, at: Date.now(), ok: !error };
  return colCache.ok;
}

/** Ghi lại lý do một sự kiện CHƯA được gửi (để quản lý thấy trong app thay vì im lặng). Mỗi (sự kiện, id, kênh) chỉ giữ 1 dòng. */
async function logSkipped(admin, event, id, chatId, reason, channel, col) {
  const sc = q => (col ? q.eq('channel', channel) : q);
  const { data: old } = await sc(admin.from('telegram_log').select('id').eq('event', event).eq('ref_id', id).eq('status', 'skipped')).maybeSingle();
  if (old) await admin.from('telegram_log').update({ at: new Date().toISOString(), error: reason, chat_id: chatId ? String(chatId) : null }).eq('id', old.id);
  else await admin.from('telegram_log').insert({ event, ref_id: id, chat_id: chatId ? String(chatId) : null, status: 'skipped', error: reason, ...(col ? { channel } : {}) });
}

/** Gửi 1 sự kiện qua các kênh theo cài đặt (idempotent: mỗi (sự kiện, id, kênh) chỉ gửi thành công 1 lần). opts.only = chỉ một kênh (gửi lại). */
export async function deliver(ctx, event, id, opts = {}) {
  const { admin, uid, isManager } = ctx;
  // 1) Lấy dữ liệu từ DB (không tin nội dung do trình duyệt gửi lên)
  let trip, refuel;
  if (event === 'refuel') {
    ({ data: refuel } = await admin.from('refuels').select('*').eq('id', id).maybeSingle());
    if (!refuel) return { skipped: 'not_found' };
    ({ data: trip } = await admin.from('trips').select('vehicle_id').eq('id', refuel.trip_id).maybeSingle());
  } else {
    ({ data: trip } = await admin.from('trips').select('*').eq('id', id).maybeSingle());
    if (!trip) return { skipped: 'not_found' };
    if (event === 'checkout' && trip.status !== 'completed') return { skipped: 'not_finished' };
  }
  const driverId = refuel ? refuel.driver_id : trip.driver_id;
  if (!isManager && driverId !== uid) return { forbidden: true };

  // Kiểm tra cấu hình SAU khi xác nhận ca/phiếu có thật và đúng người (tránh ai đó tạo dòng nhật ký tùy ý)
  const settings = await getSettings(admin);
  const channels = opts.only ? [opts.only] : channelsFor(settings, event);
  const col = await hasChannelCol(admin);

  let text, photoMap, keys;
  const prep = async () => {
    if (text) return;
    const [{ data: vehicle }, { data: prof }] = await Promise.all([
      admin.from('vehicles').select('plate, energy_type').eq('id', trip.vehicle_id).maybeSingle(),
      admin.from('profiles').select('full_name, email').eq('id', driverId).maybeSingle(),
    ]);
    const name = prof?.full_name || (prof?.email ?? '').replace('@fleetops.local', '') || '—';
    text = buildMessage(event, { name, plate: vehicle?.plate, energyType: vehicle?.energy_type, trip, refuel });
    keys = PHOTO_ORDER[event === 'refuel' ? `refuel_${refuel.energy_type === 'electric' ? 'electric' : 'fuel'}` : event];
    photoMap = (refuel ? refuel.photos : event === 'checkin' ? trip.photos_start : trip.photos_end) ?? {};
  };
  const blobs = {};   // tải mỗi ảnh một lần dù gửi nhiều kênh
  const getBlobs = async list => (await Promise.all(list.filter(k => photoMap[k]).map(async k => {
    blobs[k] ??= admin.storage.from('photos').download(photoMap[k]);
    const { data: blob, error } = await blobs[k];
    return error || !blob ? null : { key: k, name: `${k}.jpg`, blob };
  }))).filter(Boolean);

  const results = {};
  for (const ch of channels) {
    const sc = q => (col ? q.eq('channel', ch) : q);
    const skip = async (code, chat, reason) => { await logSkipped(admin, event, id, chat, reason, ch, col); return { skipped: code }; };
    let chatId, target;
    if (ch === 'telegram') {
      chatId = settings[CHAT_KEY[event]] || settings.default_chat;
      if (!ctx.token) { results[ch] = await skip('no_token', chatId, 'Chưa có biến TELEGRAM_BOT_TOKEN trên Vercel (hoặc chưa Redeploy sau khi thêm).'); continue; }
    } else {
      const cfg = gtalkEnv();
      target = gtalkTarget(settings, event);
      chatId = target.channelId + (target.subjectId ? `#${target.subjectId}` : '');
      if (!cfg.configured) { results[ch] = await skip('no_token', target.channelId, 'Chưa có biến GTALK_OA_ID / GTALK_OA_SECRET trên Vercel (hoặc chưa Redeploy sau khi thêm).'); continue; }
      if (!col) { results[ch] = { skipped: 'no_migration' }; continue; }   // không ghi được nhật ký theo kênh → không gửi (tránh gửi trùng)
    }
    if (!settings.enabled) { results[ch] = await skip('disabled', chatId, 'Gửi thông báo đang tắt hoặc chưa lưu. Vào Cài đặt → Thông báo, tick Bật gửi tin rồi Lưu cài đặt.'); continue; }
    if (!(ch === 'telegram' ? chatId : target.channelId)) { results[ch] = await skip('no_chat', null, ch === 'telegram' ? 'Chưa nhập Chat ID cho loại tin này (và chưa có Chat ID mặc định).' : 'Chưa nhập ID kênh GTalk cho loại tin này (và chưa có kênh GTalk mặc định).'); continue; }

    // 2) Giữ chỗ trong nhật ký để 2 yêu cầu cùng lúc không gửi trùng
    await sc(admin.from('telegram_log').delete().eq('event', event).eq('ref_id', id).eq('status', 'pending'))
      .lt('at', new Date(Date.now() - 2 * 60_000).toISOString());       // bản giữ chỗ cũ (hàm từng bị ngắt giữa chừng)
    const { data: slot, error: slotErr } = await admin.from('telegram_log')
      .insert({ event, ref_id: id, chat_id: String(chatId), status: 'pending', ...(col ? { channel: ch } : {}) }).select('id').single();
    if (slotErr) { results[ch] = { skipped: 'already_sent' }; continue; }

    // 3) Gửi
    try {
      await prep();
      let messageId, sentPhotos, warning = null;
      if (ch === 'telegram') {
        const photos = await getBlobs(keys);
        messageId = await sendToTelegram({ token: ctx.token, chatId, text, photos });
        sentPhotos = photos.length;
      } else {
        const policy = settings.gtalk?.photos ?? 'vehicle';   // vehicle: bỏ ảnh giấy tờ xe; all: gửi hết; none: chỉ chữ
        const list = policy === 'none' ? [] : policy === 'all' ? keys : keys.filter(k => !DOC_KEYS.includes(k));
        const photos = await Promise.all((await getBlobs(list)).map(async p => ({ name: p.name, buffer: Buffer.from(await p.blob.arrayBuffer()) })));
        const r = await sendToGtalk({ cfg: gtalkEnv(), channelId: target.channelId, subjectId: target.subjectId, text, photos, makeThumb: ctx.makeThumb, doFetch: ctx.doFetch });
        messageId = r.messageId; sentPhotos = r.photosSent; warning = r.photoError ? `Đã gửi tin nhưng ảnh lỗi: ${r.photoError}`.slice(0, 300) : null;
      }
      await admin.from('telegram_log').update({ status: 'sent', message_id: messageId || null, error: warning }).eq('id', slot.id);
      await sc(admin.from('telegram_log').delete().eq('event', event).eq('ref_id', id).eq('status', 'skipped')); // đã gửi được → xóa dòng chưa gửi cũ
      results[ch] = { ok: true, photos: sentPhotos, ...(warning ? { warning } : {}) };
    } catch (e) {
      await admin.from('telegram_log').update({ status: 'failed', error: String(e.message).slice(0, 300) }).eq('id', slot.id);
      results[ch] = { failed: true, error: e.message };
    }
  }

  // Gộp kết quả (giữ dạng cũ cho nơi gọi): có kênh nào gửi được → ok; có kênh lỗi → failed (kèm lý do)
  const list = Object.values(results);
  const out = { results };
  const ok = list.find(r => r.ok); const bad = list.find(r => r.failed);
  if (ok) { out.ok = true; out.photos = ok.photos; }
  if (bad) { out.failed = true; out.error = bad.error; }
  if (!ok && !bad) out.skipped = list[0]?.skipped ?? 'no_channel';
  return out;
}

/** Quét các sự kiện gần đây chưa gửi (vd. tài xế mất mạng ngay sau khi gửi) và gửi bù cho các kênh còn thiếu. */
export async function sweep(ctx, hours) {
  const { admin } = ctx;
  const settings = await getSettings(admin);
  const tgOk = Boolean(ctx.token), gtOk = gtalkEnv().configured;
  if (!tgOk && !gtOk) return { error: 'Chưa cấu hình TELEGRAM_BOT_TOKEN hoặc GTALK_OA_ID / GTALK_OA_SECRET trên Vercel' };
  if (!settings.enabled) return { error: 'Gửi thông báo đang tắt' };
  // Chỉ quét sự kiện trong cửa sổ ngắn VÀ sau mốc settings.since (mốc "chỉ gửi tin mới từ lúc này") → không bao giờ bắn lại lịch sử cũ
  let since = new Date(Date.now() - Math.min(hours, 24) * 3600_000).toISOString();
  if (settings.since && settings.since > since) since = settings.since;

  const [t1, t2, r] = await Promise.all([
    admin.from('trips').select('id').gte('start_time', since),
    admin.from('trips').select('id').eq('status', 'completed').gte('end_time', since),
    admin.from('refuels').select('id').gte('created_at', since),
  ]);
  const wanted = [
    ...(t1.data ?? []).map(x => ['checkin', x.id]), ...(t2.data ?? []).map(x => ['checkout', x.id]), ...(r.data ?? []).map(x => ['refuel', x.id]),
  ];
  const { data: done } = await admin.from('telegram_log').select('*').eq('status', 'sent').gte('at', since);
  const sent = new Set((done ?? []).map(x => `${x.channel ?? 'telegram'}:${x.event}:${x.ref_id}`));
  const usable = ch => (ch === 'telegram' ? tgOk : gtOk);
  const todo = wanted.filter(([e, id]) => channelsFor(settings, e).some(ch => usable(ch) && !sent.has(`${ch}:${e}:${id}`)));

  const BATCH = gtOk ? 2 : 4; // GTalk tải ảnh lâu hơn: gửi ít tin mỗi lần để không vượt thời gian của hàm
  let ok = 0, failed = 0;
  for (const [event, id] of todo.slice(0, BATCH)) {
    const r2 = await deliver(ctx, event, id);
    if (r2.ok) ok++; else if (r2.failed) failed++;
  }
  return { ok, failed, remaining: Math.max(0, todo.length - BATCH) };
}
