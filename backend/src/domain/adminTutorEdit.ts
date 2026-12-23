import { validateSchedule } from './schedule.js';
import { validDate } from './profiles.js';

const fields = [
  'university',
  'major',
  'educationLevel',
  'educationStatus',
  'startYear',
  'graduationYear',
  'achievements',
  'title',
  'experienceYears',
  'strengths',
  'teachingMethod',
  'teachingAreas',
  'travelRadius',
  'onlinePrice',
  'offlinePrice',
  'priceUnit',
  'availabilityStartDate',
  'gender',
] as const;
const modes = ['ONLINE', 'TUTOR_HOME', 'LEARNER_HOME', 'OFFLINE'];

// Admin edits can be partial. Validate dependent values against the stored profile.
export function tutorChanges(body: Record<string, unknown>, current: Record<string, any>) {
  const changes: Record<string, any> = {};
  for (const key of fields) {
    if (!(key in body)) continue;
    const value = body[key];
    if (typeof value !== 'string' || value.length > 5000)
      throw Error('Thông tin gia sư không hợp lệ hoặc vượt quá 5.000 ký tự.');
    changes[key] = value.trim();
  }
  for (const key of ['levels', 'teachingModes']) {
    const values = body[key];
    if (values === undefined) continue;
    if (
      !Array.isArray(values) ||
      !values.length ||
      values.length > 20 ||
      values.some(
        v =>
          typeof v !== 'string' ||
          !v.trim() ||
          v.length > 80 ||
          (key === 'teachingModes' && !modes.includes(v)),
      )
    )
      throw Error('Vui lòng chọn cấp học và hình thức giảng dạy hợp lệ.');
    changes[key] = [...new Set(values)];
  }
  for (const key of ['grades', 'subjects']) {
    if (Array.isArray(body[key]) && !body[key].some(v => typeof v === 'string' && v.trim()))
      throw Error('Cần chọn ít nhất một môn và một lớp dạy.');
  }
  const next = { ...current, ...changes };
  if ('startYear' in changes || 'graduationYear' in changes) {
    const year = new Date().getFullYear();
    const valid = (v: string, max: number) => !v || (/^\d{4}$/.test(v) && +v >= 1900 && +v <= max);
    if (
      !valid(next.startYear, year) ||
      !valid(next.graduationYear, year + 15) ||
      (next.startYear && next.graduationYear && +next.startYear > +next.graduationYear)
    )
      throw Error('Kiểm tra năm bắt đầu và năm tốt nghiệp.');
  }
  if ('experienceYears' in changes) {
    const years = changes.experienceYears;
    if (!/^\d+(\.\d+)?$/.test(years) || +years > 80) throw Error('Số năm kinh nghiệm phải từ 0 đến 80.');
    changes.experienceLevel =
      +years === 0
        ? 'Chưa có kinh nghiệm'
        : +years < 1
        ? 'Dưới 1 năm'
        : +years <= 2
        ? '1 - 2 năm'
        : +years <= 5
        ? '2 - 5 năm'
        : 'Trên 5 năm';
  }
  if ('priceUnit' in changes && !['HOUR', 'SESSION'].includes(next.priceUnit))
    throw Error('Đơn vị học phí không hợp lệ.');
  if ('travelRadius' in changes && !['3', '5', '10', '20'].includes(next.travelRadius))
    throw Error('Bán kính di chuyển không hợp lệ.');
  for (const key of ['onlinePrice', 'offlinePrice']) {
    const enabled = next.teachingModes?.some(
      (mode: string) => (mode === 'ONLINE') === (key === 'onlinePrice'),
    );
    if (!(key in changes) && !('teachingModes' in changes && enabled)) continue;
    if (!enabled && next[key] === '') continue;
    if (!/^\d+$/.test(next[key]) || !Number.isSafeInteger(+next[key]) || +next[key] <= 0)
      throw Error('Học phí phải là số nguyên dương.');
  }
  if ('availabilityStartDate' in changes && !validDate(next.availabilityStartDate))
    throw Error('Ngày nhận dạy không hợp lệ.');
  if ('availability' in body) {
    const slots = body.availability;
    if (
      !Array.isArray(slots) ||
      slots.some(row => !row || typeof row.startTime !== 'string' || typeof row.endTime !== 'string')
    )
      throw Error('Khung giờ không hợp lệ.');
    const error = validateSchedule(slots, false);
    if (error) throw Error(error);
    changes.availability = slots.map(({ dayOfWeek, startTime, endTime }) => ({
      dayOfWeek,
      startTime,
      endTime,
    }));
  }
  return changes;
}
