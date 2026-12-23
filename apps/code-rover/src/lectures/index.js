// Every lecture of the semester, in teaching order.
const files = import.meta.glob('./week*.js', { eager: true, import: 'default' });
export const weeks = Object.values(files).sort((first, second) => first.week - second.week);
export const lectures = weeks.flatMap((week) => week.lectures.map((lecture) => ({ ...lecture, week: week.week, topic: week.topic })));
export const lectureById = (id) => lectures.find((lecture) => lecture.id === id);
