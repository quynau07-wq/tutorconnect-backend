import {contractLessons} from './lessonSchedule.js';

export const lastLearnerMessage = 'Tài khoản cần có ít nhất 1 hồ sơ người học. Bạn có thể chỉnh sửa thông tin thay vì xoá.';

export function removalAction(activeCount: number, contracts: Record<string, any>[], history: boolean, now = new Date()) {
  if (activeCount <= 1) throw new Error(lastLearnerMessage);
  const busy = contracts.some(c => {
    if (['VOID', 'CANCELLED', 'COMPLETED'].includes(c.status)) return false;
    if (c.status === 'WAIT_FIRST_PAYMENT') return !c.reservationExpiresAtMs || c.reservationExpiresAtMs > now.getTime();
    return ['INVITED', 'ACTIVE', 'FIRST_SCHEDULED', 'AWAIT_DECISION', 'WAIT_BALANCE', 'PAUSED'].includes(c.status)
      || contractLessons('', c, now).some(l => ['UPCOMING', 'IN_PROGRESS'].includes(l.status));
  });
  if (busy) throw new Error('Không thể xoá hồ sơ vì người học đang có lịch học, gói học đang hoạt động hoặc giao dịch đang chờ xử lý.');
  return contracts.length || history ? 'ARCHIVE' : 'DELETE';
}
