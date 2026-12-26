import { describe, expect, it } from 'vitest';
import { TaskHandlerRegistry } from '../src/task-handler.registry';

describe('TaskHandlerRegistry', () => {
  it('executes the ECHO handler', async () => {
    const registry = new TaskHandlerRegistry();
    await expect(registry.execute('ECHO', { message: 'hello' }, { jobId: 'job-1', attempt: 1, signal: new AbortController().signal }))
      .resolves.toEqual({ received: { message: 'hello' } });
  });

  it('aggregates only finite numeric values', async () => {
    const registry = new TaskHandlerRegistry();
    await expect(registry.execute('AGGREGATE_NUMBERS', { values: [2, 4, 6] }, { jobId: 'job-2', attempt: 1, signal: new AbortController().signal }))
      .resolves.toEqual({ count: 3, sum: 12, average: 4, min: 2, max: 6 });
  });

  it('rejects unknown handlers instead of silently simulating work', async () => {
    const registry = new TaskHandlerRegistry();
    await expect(registry.execute('UNKNOWN_TASK', {}, { jobId: 'job-3', attempt: 1, signal: new AbortController().signal }))
      .rejects.toThrow('No task handler registered');
  });

  it('rejects invalid numeric payloads', async () => {
    const registry = new TaskHandlerRegistry();
    await expect(registry.execute('AGGREGATE_NUMBERS', { values: [1, '2'] }, { jobId: 'job-4', attempt: 1, signal: new AbortController().signal }))
      .rejects.toThrow('array of finite numbers');
  });
});
