export const LEARNING_SUBJECTS = ['Toán', 'Ngữ văn', 'Tiếng Anh', 'Vật lý', 'Hóa học', 'Sinh học', 'Lịch sử', 'Địa lý', 'Tin học'];
export const STUDY_TRACKS = [
  {id: 'NATURAL', label: 'Tự nhiên', subjects: ['Toán', 'Vật lý', 'Hóa học', 'Sinh học']},
  {id: 'SOCIAL', label: 'Xã hội', subjects: ['Ngữ văn', 'Lịch sử', 'Địa lý']},
  {id: 'A00', label: 'A00 · Toán, Lý, Hóa', subjects: ['Toán', 'Vật lý', 'Hóa học']},
  {id: 'A01', label: 'A01 · Toán, Lý, Anh', subjects: ['Toán', 'Vật lý', 'Tiếng Anh']},
  {id: 'B00', label: 'B00 · Toán, Hóa, Sinh', subjects: ['Toán', 'Hóa học', 'Sinh học']},
  {id: 'C00', label: 'C00 · Văn, Sử, Địa', subjects: ['Ngữ văn', 'Lịch sử', 'Địa lý']},
  {id: 'D01', label: 'D01 · Toán, Văn, Anh', subjects: ['Toán', 'Ngữ văn', 'Tiếng Anh']},
  {id: 'CUSTOM', label: 'Tự chọn môn', subjects: [] as string[]},
];
export type LearningPreferences = {track: string; customSubjects: string[]; targetScore: number; weeklyHours: number};
export type Assessment = {subject: string; score: number; recordedAt: string};
export const defaultLearningPreferences = (): LearningPreferences => ({track: 'NATURAL', customSubjects: [], targetScore: 8, weeklyHours: 6});
export function validateLearningPreferences(value: unknown): LearningPreferences {
  const p = value as LearningPreferences | null;
  if (!p || !STUDY_TRACKS.some(t => t.id === p.track)) throw new Error('Vui lòng chọn định hướng học.');
  if (!Array.isArray(p.customSubjects) || p.customSubjects.length > LEARNING_SUBJECTS.length || p.customSubjects.some(s => !LEARNING_SUBJECTS.includes(s)) || new Set(p.customSubjects).size !== p.customSubjects.length) throw new Error('Danh sách môn tự chọn không hợp lệ.');
  if (p.track === 'CUSTOM' && !p.customSubjects.length) throw new Error('Chọn ít nhất một môn cho lộ trình.');
  if (!Number.isFinite(p.targetScore) || p.targetScore < 1 || p.targetScore > 10) throw new Error('Điểm mục tiêu phải từ 1 đến 10.');
  if (!Number.isFinite(p.weeklyHours) || p.weeklyHours < 1 || p.weeklyHours > 30 || !Number.isInteger(p.weeklyHours * 2)) throw new Error('Thời gian học từ 1 đến 30 giờ/tuần, theo bước 0,5 giờ.');
  return {track: p.track, customSubjects: p.track === 'CUSTOM' ? [...p.customSubjects] : [], targetScore: p.targetScore, weeklyHours: p.weeklyHours};
}
export function planSubjects(p: LearningPreferences): string[] {
  return p.track === 'CUSTOM' ? p.customSubjects : STUDY_TRACKS.find(t => t.id === p.track)?.subjects || [];
}
export function validateAssessment(value: unknown, p: LearningPreferences): {subject: string; score: number} {
  const a = value as Assessment | null;
  if (!a || !planSubjects(p).includes(a.subject)) throw new Error('Môn học không thuộc lộ trình hiện tại.');
  if (!Number.isFinite(a.score) || a.score < 0 || a.score > 10) throw new Error('Điểm kết quả phải từ 0 đến 10.');
  return {subject: a.subject, score: a.score};
}
export function buildLearningPlan(p: LearningPreferences, assessments: Assessment[] = [], grade = '', goal = '') {
  const subjects = planSubjects(p).map(subject => {
    const recent = assessments.filter(a => a.subject === subject).slice(-3);
    const score = recent.length ? Math.round(recent.reduce((sum, a) => sum + a.score, 0) / recent.length * 10) / 10 : null;
    const gap = score === null ? 2 : Math.max(0, p.targetScore - score);
    const stage = score === null ? 'Đánh giá đầu vào' : score < Math.min(5, p.targetScore) ? 'Củng cố nền tảng' : score < p.targetScore ? 'Luyện tập trọng tâm' : 'Vận dụng và duy trì';
    const reason = score === null ? 'Chưa có điểm. Làm bài đánh giá để điều chỉnh sát năng lực.' : `Trung bình ${recent.length} kết quả gần nhất: ${score}/10; mục tiêu ${p.targetScore}/10.`;
    const tasks = score === null
      ? ['Làm bài đánh giá theo trình độ, ghi lại phần chưa hiểu.', 'Ôn các kiến thức còn thiếu từ bài đánh giá.', 'Luyện từng dạng bài và chữa lỗi.', 'Kiểm tra lại, cập nhật điểm để điều chỉnh.']
      : score < Math.min(5, p.targetScore)
        ? ['Ôn khái niệm và ví dụ cơ bản.', 'Làm bài cơ bản, ghi lại lỗi thường gặp.', 'Luyện lại phần yếu trước khi tăng độ khó.', 'Kiểm tra nền tảng và cập nhật kết quả.']
        : score < p.targetScore
          ? ['Phân tích lỗi và chọn dạng bài cần cải thiện.', 'Luyện dạng bài còn yếu theo mục tiêu điểm.', 'Làm bài tổng hợp có giới hạn thời gian.', 'Đánh giá mức tiến bộ và cập nhật kết quả.']
          : ['Ôn ngắn các nội dung đã vững.', 'Luyện bài vận dụng có giải thích cách làm.', 'Làm bài tổng hợp để duy trì kết quả.', 'Kiểm tra lại và xem xét nâng mục tiêu.'];
    return {subject, score, stage, reason, tasks, weight: 1 + gap, recent};
  });
  // Allocate in five-minute units, keeping the exact weekly budget and a minimum for every subject.
  const units = p.weeklyHours * 12;
  const available = units - subjects.length;
  const totalWeight = subjects.reduce((sum, s) => sum + s.weight, 0);
  const shares = subjects.map(s => available * s.weight / totalWeight);
  const allocations = shares.map(share => 1 + Math.floor(share));
  const remainder = units - allocations.reduce((sum, n) => sum + n, 0);
  shares.map((share, index) => ({index, fraction: share % 1})).sort((a, b) => b.fraction - a.fraction).slice(0, remainder).forEach(({index}) => allocations[index]++);
  return {
    trackLabel: STUDY_TRACKS.find(t => t.id === p.track)?.label || '', grade, goal,
    weeklyHours: p.weeklyHours, targetScore: p.targetScore,
    subjects: subjects.map(({weight: _weight, ...s}, index) => ({...s, weeklyMinutes: allocations[index] * 5})),
  };
}
export type LearningPlan = ReturnType<typeof buildLearningPlan>;
