# FleetOps — Quản lý xe, ODO & nhiên liệu

Một link duy nhất, đăng nhập xong hệ thống tự chuyển theo **role**:
- `manager` → trang **Quản lý** (`/manager`): đội xe, nhật ký ca, duyệt nhiên liệu.
- `driver` → trang **Tài xế** (`/driver`): nhận xe, đổ nhiên liệu, trả xe.

Stack: Vite + React + TypeScript · Supabase (Auth, Postgres, Storage) · Vercel · GitHub.

## Cấu trúc
```
prototype/   Bản gốc HTML/JS (localStorage) — nguồn để port logic & giao diện
src/         App React (Login, ManagerHome, DriverHome, auth theo role)
supabase/    schema.sql (bảng + RLS + storage), seed.sql
```

## Thiết lập
1. **Supabase**: tạo project → SQL Editor chạy `supabase/schema.sql`, rồi `supabase/seed.sql`.
2. Tạo user ở Authentication → Users. Tài xế dùng email dạng `<MSNV>@fleetops.local` (ví dụ `12345@fleetops.local`) và đăng nhập chỉ cần gõ MSNV; nhớ tick *Auto Confirm User*. Đặt `full_name` trong user metadata. Mặc định ai cũng là `driver`; nâng quản lý:
   ```sql
   update profiles set role = 'manager' where id = '<user-uuid>';
   ```
   Hoặc chạy nhanh `supabase/test-users.sql` để có sẵn 2 tài khoản test (admin + tài xế MSNV 10001).
3. Chạy local:
   ```bash
   cp .env.example .env   # điền URL + anon key
   npm install && npm run dev
   ```
4. **Vercel**: Import repo này từ GitHub (Framework: Vite, Root Directory để trống), thêm 2 biến môi trường `SUPABASE_URL`, `SUPABASE_ANON_KEY` (không cần tiền tố VITE_). Mỗi lần push là tự deploy.

## Việc tiếp theo
- ✅ Tab tài xế đã làm: Chụp hình đầu ca, Cấp nhiên liệu / Cấp điện (một phiếu chung, xe dầu = lít, xe điện = kWh theo `vehicles.energy_type`), Chụp hình cuối ca.
- ✅ Trang quản lý đã làm: Đội xe, Nhật ký ca (xem ảnh đầu/cuối ca, cảnh báo vượt định mức), Duyệt nhiên liệu/điện, Cài đặt (thêm/sửa xe, sửa hồ sơ người dùng).
- Siết RLS cập nhật `vehicles` của tài xế bằng RPC.

## Quy ước (bắt chước gxt-driver-truck)
- **Màu/giao diện**: teal GHN `#0F9B94`, font Roboto, bo góc 12, nút gradient; trang tài xế giới hạn 480px. Biến CSS ở đầu `src/styles.css`.
- **Lưu ảnh**: file trên Supabase Storage (bucket `photos`, tối đa 5MB), DB chỉ lưu đường dẫn trong cột jsonb (`photos_start`, `photos_end`), đọc lại bằng signed URL 7 ngày (`src/lib/storage.ts`).

## Nhật ký cập nhật
Các điều chỉnh của app được ghi theo ngày trong `src/changelog.json` → `CHANGELOG.md` (chạy `npm run changelog`). Trong app: Quản lý → tab 📝 Cập nhật.

## Thông báo Telegram
Tài xế vào ca / sạc điện (cấp nhiên liệu) / kết thúc ca → bot tự gửi tin theo mẫu kèm ảnh vào nhóm Telegram.
1. Tạo bot với @BotFather, lấy token. **Không dán token vào chat hay commit vào repo.**
2. Vercel → Settings → Environment Variables: thêm `TELEGRAM_BOT_TOKEN` (Sensitive), rồi Redeploy.

**GTalk OA (tuỳ chọn):** chạy `supabase/migration-021-notify-channel.sql`, thêm `GTALK_OA_ID`, `GTALK_OA_SECRET` (Sensitive; tuỳ chọn `GTALK_BASE_URL`, mặc định là máy chủ GTalk production) trên Vercel rồi Redeploy. Sau đó vào Cài đặt → Thông báo, nhập ID kênh và chọn kênh gửi cho từng loại tin.
3. Supabase → SQL Editor: chạy `supabase/migration-008-telegram.sql`.
4. Thêm bot vào nhóm, rồi trong app: Quản lý → Cài đặt → Thông báo Telegram: nhập Chat ID, bật, Gửi thử, Lưu.
Mẫu tin nằm trong `api/_telegram.js` (hàm `buildMessage`).

### Gửi tự động từ database (khuyến nghị)
Chạy `supabase/migration-009-telegram-trigger.sql` (cần bật extension `pg_net`, và `pg_cron` cho quét bù). Rồi trong app: Cài đặt → Thông báo Telegram → ⚡ Gửi tự động: tạo mã bí mật, đặt vào biến Vercel `TELEGRAM_HOOK_SECRET`, Lưu và Kiểm tra kết nối. Từ đó mỗi ca/phiếu được lưu là database tự gọi `/api/telegram-hook` để gửi tin; mỗi sự kiện chỉ gửi một lần.

## Phân quyền
- **driver**: trang tài xế. **manager** (admin): đội xe, nhật ký ca, duyệt, tai nạn, người dùng, nhật ký thao tác (không thấy cấu hình Telegram/bí mật/cập nhật app).
- **dev**: toàn quyền, thêm Cài đặt Telegram, tab Cập nhật. Chạy `migration-013-dev-role.sql`, tạo tài khoản rồi nâng: `update public.profiles set role='dev' where email='dev@fleetops.local';`

## AI đọc hóa đơn sạc điện
Chạy `supabase/migration-015-refuel-ai.sql`, thêm biến Vercel `ANTHROPIC_API_KEY` (hoặc `GEMINI_API_KEY` + tùy chọn `GEMINI_MODEL`, mặc định `gemini-2.5-flash`; `AI_PROVIDER=gemini` để ép dùng Gemini) (tùy chọn `ANTHROPIC_MODEL`, mặc định `claude-sonnet-5-5`) rồi Redeploy. Trong Duyệt nhiên liệu/điện: chọn khoảng ngày → 🤖 AI đọc hóa đơn → tải Excel/CSV. Không đọc được hóa đơn → trạm mặc định "Sạc tại kho M12".
