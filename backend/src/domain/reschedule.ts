import { contractLessons, weekBounds } from './lessonSchedule.js';
import { minutes } from './schedule.js';
import { overlaps } from './bookingLocks.js';

type Slot = { date: string; startTime: string; endTime: string };
export type LessonMove = {
  index: number;
  before: Slot;
  after: Slot;
  title: string;
};
const slot = ({ date, startTime, endTime }: Slot) => ({
  date,
  startTime,
  endTime,
});
const key = (s: Slot) => s.date + 'T' + s.startTime;
const duration = (s: Slot) => minutes(s.endTime) - minutes(s.startTime);
export const signature = (moves: LessonMove[]) =>
  JSON.stringify(
    moves.map(m => [m.index, slot(m.before), slot(m.after), m.title]),
  );

// Reassign the sorted time slots, never the lessons or their records.
export function planChange(
  id: string,
  data: Record<string, any>,
  index: number,
  proposal: Slot,
) {
  const lessons: Slot[] = data.lessons;
  const slots = lessons.map((l, i) => slot(i === index ? proposal : l));
  if (slots.some((s, i) => i !== index && overlaps(s, proposal)))
    throw Error('Trùng buổi khác trong gói.');
  if (slots.slice(1).some(s => key(s) <= key(slots[0])))
    throw Error('Buổi đầu phải trước các buổi còn lại.');
  const week = weekBounds(proposal.date);
  if (slots.filter(l => l.date >= week.start && l.date <= week.end).length > 2)
    throw Error('Không vượt quá 2 buổi/tuần trong cùng gói học.');
  const finalSlots = slots.slice();
  if (index > 0) {
    const [moving] = finalSlots.splice(index, 1);
    const next = finalSlots.findIndex(s => key(s) > key(moving));
    finalSlots.splice(next < 0 ? finalSlots.length : next, 0, moving);
  }
  if (finalSlots.some((s, i) => i > 0 && key(s) <= key(finalSlots[i - 1])))
    throw Error(
      'Lịch hiện tại không đúng thứ tự, cần điều chỉnh buổi bị lệch trước.',
    );
  const states = contractLessons(id, data);
  const moves: LessonMove[] = [];
  for (const [i, after] of finalSlots.entries()) {
    const before = slot(lessons[i]);
    if (key(before) === key(after) && before.endTime === after.endTime)
      continue;
    const record = data.lessonRecords?.[i];
    if (
      (states[i].status === 'WAIT_DECISION' ||
        states[i].status === 'WAIT_BALANCE') &&
      Date.parse(key(before) + ':00+07:00') <= Date.now()
    )
      throw Error('Buổi dự kiến đã quá giờ, vui lòng liên hệ quản trị viên.');
    if (
      (i !== index &&
        !['UPCOMING', 'WAIT_DECISION', 'WAIT_BALANCE'].includes(
          states[i].status,
        )) ||
      ['CONFIRMED', 'DISPUTED', 'REPORTED'].includes(
        record?.attendance?.status,
      ) ||
      Date.parse(key(after) + ':00+07:00') <= Date.now()
    )
      throw Error(
        'Không thể xếp lại buổi ' +
          (i + 1) +
          ' vì đã đến giờ hoặc đã có điểm danh.',
      );
    if (duration(before) !== duration(after))
      throw Error('Không thể đổi thứ tự các buổi khác thời lượng.');
    moves.push({
      index: i,
      before,
      after,
      title: record?.teachingPlan?.title || '',
    });
  }
  if (!moves.length) throw Error('Lịch không thay đổi.');
  for (const [n, r] of Object.entries(data.lessonRecords || {}) as [
    string,
    any,
  ][]) {
    if (Number(n) === index || r.change?.status !== 'PENDING') continue;
    const occupied = r.change.moves?.map((m: LessonMove) => m.index) || [
      Number(n),
    ];
    if (moves.some(m => occupied.includes(m.index)))
      throw Error(
        'Buổi ' +
          (Number(n) + 1) +
          ' đang có đề nghị liên quan. Hãy xử lý đề nghị đó trước.',
      );
  }
  return {
    moves,
    lessons: lessons.map((lesson, i) => ({ ...lesson, ...finalSlots[i] })),
  };
}
