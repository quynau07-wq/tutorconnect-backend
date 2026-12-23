// Firebase email/password requires an email-shaped identifier. This namespace
// cannot receive mail and is reserved for logins created by a parent.
const suffix = '@students.tutorconnect.invalid';
export const normalizeLogin = (value: string) => value.trim().toLowerCase();
export const isStudentLogin = (value: string) => normalizeLogin(value).endsWith(suffix);
export function loginLabel(value: string) {
  return isStudentLogin(value) ? value.slice(0, -suffix.length) : value;
}
export function loginEmail(value: string) {
  const login = normalizeLogin(value);
  return login.includes('@') ? login : login + suffix;
}
export function studentAccountError(username: string, password: string) {
  if (!/^[a-z0-9][a-z0-9_]{3,29}$/.test(normalizeLogin(username)))
    return 'Tên đăng nhập cần 4–30 ký tự, chỉ gồm chữ không dấu, số và dấu gạch dưới. Hãy bắt đầu bằng chữ hoặc số.';
  if (password.length < 8 || password.length > 128 || !/[A-Z]/.test(password) ||
      !/\d/.test(password) || !/[^A-Za-z0-9\s]/.test(password))
    return 'Mật khẩu cần 8–128 ký tự, gồm chữ hoa, số và ký tự đặc biệt.';
}
