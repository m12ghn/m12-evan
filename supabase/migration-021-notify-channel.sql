-- Migration 021: nhật ký gửi tin theo KÊNH (telegram / gtalk). Chạy được nhiều lần.
-- Một ca / phiếu có thể gửi cả Telegram và GTalk; mỗi kênh chỉ gửi thành công 1 lần.
alter table public.telegram_log add column if not exists channel text not null default 'telegram' check (channel in ('telegram','gtalk'));
drop index if exists public.telegram_log_once_idx;
create unique index if not exists telegram_log_once_idx on public.telegram_log (event, ref_id, channel) where status in ('sent','pending');
notify pgrst, 'reload schema';
