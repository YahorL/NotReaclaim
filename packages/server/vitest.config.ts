import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    // Vitest 3+ fakes every timer API it finds but nextTick/queueMicrotask (performance, requestAnimationFrame, ...)
    // on a bare vi.useFakeTimers(); these tests were written against the narrower set Vitest 1 faked,
    // so keep that set (the list the Vitest 3 migration guide gives to restore it).
    fakeTimers: { toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate', 'Date'] },
  },
});
