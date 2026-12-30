/**
 * @fileoverview Exercise the same argument repairs as the running Archive server.
 * @module tests/helpers/run-tool-contract
 */
import { runToolContract as runContract } from '@cyanheads/mcp-ts-core/testing';
import { inputHandling } from '@/config/input-handling.js';

/** Keep the framework's default repairs from masking an Archive-specific rejection. */
export const runToolContract: typeof runContract = (definition, input, options) =>
  runContract(definition, input, { input: inputHandling, ...options });
