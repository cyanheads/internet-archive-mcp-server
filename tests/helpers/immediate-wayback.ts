/**
 * @fileoverview Isolate transport and parsing tests from the process-wide queue.
 * The pacing suite runs both tools with the actual scheduler.
 * @module tests/helpers/immediate-wayback
 */
import { beforeEach, vi } from 'vitest';
import { waybackQueue } from '@/services/wayback/wayback-pacing.js';

beforeEach(() => {
  const spy = vi
    .spyOn(waybackQueue, 'run')
    .mockImplementation((_route, _remaining, _signal, task) => task());
  return () => spy.mockRestore();
});
