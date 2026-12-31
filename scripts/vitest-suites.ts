const memoryTests = 'src/**/*.memory.test.ts';

export function testSuite(exclude: string[]) {
  return process.env.PLUMBUS_MEMORY_TEST === '1'
    ? { include: [memoryTests], exclude, pool: 'forks' as const, maxWorkers: 1 }
    : { include: ['src/**/*.test.ts'], exclude: [...exclude, memoryTests] };
}
