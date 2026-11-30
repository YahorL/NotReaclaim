import { beforeEach, afterAll } from 'vitest';
import { prisma } from '../src/client.js';

const TABLES = [
  'NotHereSlot',
  'PendingGoogleDelete',
  'InviteCode',
  'Subtask',
  'ScheduledBlock',
  'CalendarEvent',
  'Task',
  'Category',
  'Habit',
  'Settings',
  'User',
];

beforeEach(async () => {
  const list = TABLES.map((t) => `"${t}"`).join(', ');
  await prisma.$executeRawUnsafe(`TRUNCATE TABLE ${list} RESTART IDENTITY CASCADE;`);
});

afterAll(async () => {
  await prisma.$disconnect();
});
