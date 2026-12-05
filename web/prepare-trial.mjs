import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { addCalendarDays, localCalendar, weekday } from '../dist/calendar.js';

// Invented local data only. Do not load .env, edit config or overwrite an existing file.
const date = localCalendar(Date.now(), process.env.MUSE_TIMEZONE || 'Asia/Shanghai').date;
const day = weekday(date);
const table = JSON.parse(await readFile(new URL('../src/fixtures/synthetic-timetable.json', import.meta.url), 'utf8'));
table.label = '本地试用课表（全部虚构）';
table.termStart = addCalendarDays(date, 1 - day);
table.courses = [
  { id: 'trial-paper', name: '虚构纸桥设计', weekday: day, weeks: [1, 2, 3, 4], periods: [1, 2], classroom: '虚构星河楼 A-103' },
  { id: 'trial-color', name: '虚构色彩实验', weekday: day, weeks: [1, 2, 3, 4], periods: [3, 4], classroom: '虚构云帆楼 B-202' },
];
await mkdir('data', { recursive: true });
try {
  await writeFile('data/trial-timetable.json', `${JSON.stringify(table, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  console.log('已为本周生成纯虚构课表：data/trial-timetable.json。按 README 启动即可查看。');
} catch (error) {
  if (error.code !== 'EEXIST') throw new Error('无法准备本地试用课表');
  console.log('data/trial-timetable.json 已存在，已保留原文件；日期范围请参照 README。');
}
