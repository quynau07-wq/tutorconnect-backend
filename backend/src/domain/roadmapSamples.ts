import type {LessonView, RoadmapDetail} from './roadmap.js';

export function sampleRoadmaps(): RoadmapDetail[] {
  return ['Toán', 'Tiếng Anh', 'Vật lý'].map((subject, index) => {
    const id = 'sample-' + index;
    const pending = index === 2;
    const titles = [
      ['Mệnh đề và tập hợp', 'Các phép toán trên tập hợp', 'Hàm số bậc hai', 'Đồ thị và ứng dụng', 'Phương trình quy về bậc hai'],
      ['Các thì cơ bản', 'Câu điều kiện', 'Mệnh đề quan hệ', 'Luyện đọc hiểu'],
      ['Độ dịch chuyển và quãng đường', 'Tốc độ và vận tốc', 'Chuyển động biến đổi', 'Định luật Newton'],
    ][index];
    const done = pending ? 0 : 2 - index;
    const lessons: LessonView[] = titles.map((title, i) => {
      const lessonId = id + '-' + i;
      const graded = i === 0;
      const submitted = i === 1 && i < done;
      return {
        id: lessonId, roadmapId: id, orderIndex: i + 1, title, estimatedSessions: i % 2 + 1,
        description: 'Ôn kiến thức trọng tâm, phân tích ví dụ và thực hành theo từng dạng bài.',
        status: pending || i > done ? 'UPCOMING' : i === done ? 'IN_PROGRESS' : 'COMPLETED',
        ...(!pending && i <= done && {
          homework: {lessonId, title: 'Luyện tập · ' + title, instructions: 'Hoàn thành bài 1 đến bài 5 trong sách bài tập. Trình bày các bước giải và chụp rõ từng trang bài làm.',
            attachments: [], dueDate: new Date(Date.now() + (i === done ? 12 : -48) * 3600000).toISOString()},
          submission: {
            lessonId, status: graded ? 'GRADED' : submitted ? 'SUBMITTED' : 'NOT_SUBMITTED',
            submissionFiles: [], note: '',
            ...((graded || submitted) && {submittedAt: new Date(Date.now() - 72 * 3600000).toISOString()}),
            ...(graded && {score: 8.5, maxScore: 10, gradedAt: new Date(Date.now() - 24 * 3600000).toISOString(),
              tutorFeedback: 'Em nắm chắc kiến thức và trình bày rõ ràng. Ở câu 4, em nhớ kiểm tra lại điều kiện trước khi kết luận nhé.'}),
          },
        }),
      };
    });
    return {
      id, subject, lessons, learnerId: 'demo-learner', tutorId: 'demo-tutor-' + index,
      contractId: 'demo-contract-' + index, packageId: 'MONTH_1',
      tutorName: ['Nguyễn Minh Anh', 'Trần Thu Hà', 'Lê Hoàng Nam'][index],
      curriculum: 'GDPT 2018', targetGoal: ['Đạt 9 điểm học kỳ II', 'Đọc hiểu và viết câu chính xác', 'Nắm vững phần cơ học'][index],
      status: pending ? 'PENDING_APPROVAL' : 'ACTIVE', canApprove: true, canSubmit: true,
      completedLessons: done, totalLessons: lessons.length, progress: Math.round(100 * done / lessons.length),
    };
  });
}
