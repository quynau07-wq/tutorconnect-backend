// Date-only values use Vietnam time consistently on the app and server.
export function vietnamToday(now = new Date()) {
  return new Date(now.getTime() + 7 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

export function validateJobStartDate(value: unknown, today = vietnamToday()): string | null {
  if (typeof value !== 'string' || !value.trim()) return 'Vui lòng chọn ngày bắt đầu học.';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0, 10) !== value) return 'Ngày bắt đầu học không hợp lệ.';
  if (value < today) return 'Ngày bắt đầu học phải từ hôm nay trở đi.';
  return null;
}
