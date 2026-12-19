import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  test: {
    environment: 'jsdom',
    globals: true,
    setupFiles: ['./src/test/setup.ts'],
    include: ['src/**/*.test.{ts,tsx}'],
    // Before each test: undo vi.spyOn spies (restoreMocks) and reset every vi.fn() to the
    // implementation it was created with, with no calls recorded (mockReset). That is what
    // restoreMocks alone did up to Vitest 3; since Vitest 4 it only restores vi.spyOn spies.
    restoreMocks: true,
    mockReset: true,
    // Vitest 3+ fakes every timer API it finds but nextTick/queueMicrotask (performance, requestAnimationFrame, ...)
    // on a bare vi.useFakeTimers(); these tests were written against the narrower set Vitest 1 faked,
    // so keep that set (the list the Vitest 3 migration guide gives to restore it).
    fakeTimers: { toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate', 'Date'] },
  },
});
