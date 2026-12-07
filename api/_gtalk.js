// Gửi tin vào kênh OA của GTalk (GHN GTalk REST API). File bắt đầu bằng "_" nên Vercel không coi là endpoint.
// Biến môi trường (Vercel, KHÔNG dùng tiền tố VITE_): GTALK_OA_ID, GTALK_OA_SECRET (oaToken = "<id>:<secret>"), GTALK_BASE_URL (tùy chọn)
//   Production: https://mbff.ghn.vn (mặc định) — Test: https://test-api.mbff.ghn.tech

export const DOC_KEYS = ['insurance', 'mortgage'];   // ảnh giấy tờ xe (bảo hiểm, giấy thế chấp): mặc định không gửi sang GTalk

export function gtalkEnv(env = process.env) {
  const id = env.GTALK_OA_ID, secret = env.GTALK_OA_SECRET;
  return { configured: Boolean(id && secret), oaId: id ?? '', oaToken: `${id ?? ''}:${secret ?? ''}`, secret: secret ?? '', base: (env.GTALK_BASE_URL || 'https://mbff.ghn.vn').replace(/\/+$/, '') };
}

const scrub = (msg, cfg) => [cfg.secret, cfg.oaToken].filter(s => s && s !== ':').reduce((m, s) => m.split(s).join('***'), String(msg ?? ''));
let seq = 0;
const clientMsgId = () => `${Date.now()}${String(++seq % 1000).padStart(3, '0')}`;   // duy nhất cho từng tin

/** Gọi một endpoint JSON của GTalk; ném lỗi tiếng Việt nếu errorCode khác "success". */
async function api(cfg, path, body, doFetch = fetch) {
  let res, json;
  try {
    res = await doFetch(`${cfg.base}/api/gtalk/${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...body, oaToken: cfg.oaToken }), signal: AbortSignal.timeout(20_000) });
    json = await res.json();
  } catch (e) { throw new Error(scrub(`Không kết nối được GTalk: ${e.message}`, cfg)); }
  if (json?.errorCode !== 'success') {
    const code = json?.error?.errorCode || json?.errorCode || res.status;
    throw new Error(scrub(`GTalk: ${code}${json?.error?.errorMessage ? ` - ${json.error.errorMessage}` : ''}`, cfg));
  }
  return json.data ?? {};
}

/** Gửi tin chữ. Trả về globalMsgId (chuỗi: ID 64-bit không được đổi sang số). */
export async function sendGtalkText({ cfg, channelId, subjectId, text, doFetch }) {
  const data = await api(cfg, 'send-message', {
    channelId: String(channelId), clientMsgId: clientMsgId(), ...(subjectId ? { subjectId: Number(subjectId) } : {}),
    content: { text, parseMode: 'PLAIN_TEXT' },
  }, doFetch);
  return String(data.globalMsgId ?? '');
}

/** Tải một ảnh JPEG lên GTalk (initiate → PUT ảnh + ảnh nhỏ → complete). makeThumb(buffer) → { buffer, width, height, thumb } */
export async function uploadGtalkImage({ cfg, channelId, name, buffer, makeThumb, doFetch = fetch }) {
  const { thumb, width, height } = await makeThumb(buffer);
  const init = await api(cfg, 'initiate-upload', {
    ChannelId: String(channelId), FileName: name, FileSize: String(buffer.length), MimeType: 'image/jpeg', Metadata: JSON.stringify({ width, height }),
  }, doFetch);
  try {
    const put = async (url, body) => {
      const r = await doFetch(url, { method: 'PUT', headers: { 'Content-Type': 'image/jpeg' }, body, signal: AbortSignal.timeout(30_000) });
      if (!r.ok) throw new Error(`Tải ảnh lên GTalk lỗi (${r.status}${r.status === 403 ? ': liên kết đã hết hạn' : ''})`);
    };
    await Promise.all([put(init.PresignedURL, buffer), put(init.PresignedThumbURL, thumb)]);
    const done = await api(cfg, 'complete-upload', { UploadId: init.UploadId }, doFetch);
    return { fileId: String(done.Id), width, height };
  } catch (e) {
    api(cfg, 'cancel-upload', { UploadId: init.UploadId }, doFetch).catch(() => {});   // dọn lượt tải dở, không chặn lỗi gốc
    throw e;
  }
}

/** Ảnh nhỏ ≤ 600×600: dùng thư viện sharp nếu có; không có thì dùng nguyên ảnh gốc làm ảnh nhỏ (ảnh trong app đã nén ≈1280px). */
export async function defaultMakeThumb(buffer) {
  try {
    const sharp = (await import('sharp')).default;
    const meta = await sharp(buffer).metadata();
    const thumb = await sharp(buffer).resize(600, 600, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 80 }).toBuffer();
    return { thumb, width: meta.width, height: meta.height };
  } catch {
    const { jpegSize } = await import('./_jpeg.js');
    const s = jpegSize(buffer);
    return { thumb: buffer, width: s.width, height: s.height };
  }
}

/**
 * Gửi tin vào GTalk: nếu có ảnh thì gửi MỘT tin ảnh (album, chú thích = nội dung tin); ảnh lỗi hoặc API không nhận album thì gửi chữ + từng ảnh.
 * photos: [{ name, buffer }]. Trả về { messageId, photosSent, photoError }.
 */
export async function sendToGtalk({ cfg, channelId, subjectId, text, photos = [], makeThumb = defaultMakeThumb, doFetch }) {
  const ups = [];
  let photoError = null;
  let next = 0;
  const worker = async () => {
    while (next < photos.length) {
      const p = photos[next++];
      try { ups.push({ ...(await uploadGtalkImage({ cfg, channelId, name: p.name, buffer: p.buffer, makeThumb, doFetch })), name: p.name }); }
      catch (e) { photoError = photoError ?? `${p.name}: ${e.message}`; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(3, photos.length) }, worker));
  ups.sort((a, b) => photos.findIndex(p => p.name === a.name) - photos.findIndex(p => p.name === b.name));

  const subject = subjectId ? { subjectId: Number(subjectId) } : {};
  const sendAttach = (items, caption) => api(cfg, 'send-message', {
    channelId: String(channelId), clientMsgId: clientMsgId(), ...subject,
    content: { attachment: { ...(caption ? { caption } : {}), items: items.map(i => ({ image: { fileId: i.fileId, width: i.width, height: i.height } })) } },
  }, doFetch);

  if (!ups.length) return { messageId: await sendGtalkText({ cfg, channelId, subjectId, text, doFetch }), photosSent: 0, photoError };
  try {
    const data = await sendAttach(ups, text);
    return { messageId: String(data.globalMsgId ?? ''), photosSent: ups.length, photoError };
  } catch (e) {
    if (ups.length === 1) throw e;
    // Album nhiều ảnh không được nhận: gửi chữ, rồi từng ảnh một
    const messageId = await sendGtalkText({ cfg, channelId, subjectId, text, doFetch });
    let sent = 0;
    for (const u of ups) { try { await sendAttach([u]); sent++; } catch (e2) { photoError = photoError ?? `${u.name}: ${e2.message}`; } }
    return { messageId, photosSent: sent, photoError };
  }
}
