import { Injectable } from '@nestjs/common';

export interface TaskContext { jobId: string; attempt: number; signal: AbortSignal; }
export type TaskHandler = (payload: Record<string, unknown>, context: TaskContext) => Promise<unknown> | unknown;

/** Explicit allow-listed task registry. Never evaluates arbitrary submitted JavaScript. */
@Injectable()
export class TaskHandlerRegistry {
  private readonly handlers = new Map<string, TaskHandler>();

  constructor() {
    this.register('ECHO', async (payload) => ({ received: payload }));
    this.register('TRANSFORM_JSON', async (payload) => ({
      keys: Object.keys(payload),
      values: payload,
      serialized: JSON.stringify(payload),
    }));
    this.register('AGGREGATE_NUMBERS', async (payload) => {
      const values = payload.values;
      if (!Array.isArray(values) || values.some(v => typeof v !== 'number' || !Number.isFinite(v))) {
        throw new Error('AGGREGATE_NUMBERS requires payload.values to be an array of finite numbers');
      }
      const sum = values.reduce((total: number, value: number) => total + value, 0);
      return { count: values.length, sum, average: values.length ? sum / values.length : 0, min: values.length ? Math.min(...values) : null, max: values.length ? Math.max(...values) : null };
    });
  }

  register(type: string, handler: TaskHandler) {
    const key = type.trim().toUpperCase();
    if (!/^[A-Z][A-Z0-9_]{1,63}$/.test(key)) throw new Error('Task type must be a 2–64 character uppercase identifier');
    if (this.handlers.has(key)) throw new Error(`Task handler already registered: ${key}`);
    this.handlers.set(key, handler);
  }

  async execute(type: string, payload: Record<string, unknown>, context: TaskContext) {
    const handler = this.handlers.get(type.toUpperCase());
    if (!handler) throw new Error(`No task handler registered for type "${type}". Register a handler in TaskHandlerRegistry.`);
    return handler(payload, context);
  }

  list() { return [...this.handlers.keys()]; }
}
