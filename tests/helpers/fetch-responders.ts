/** @fileoverview tests/helpers/fetch-responders.ts — Timed and sequential HTTP fixtures. */
import type { FetchMockResponder } from '@cyanheads/mcp-ts-core/testing';

type Responder = Exclude<FetchMockResponder, Response>;

/** Repeat the last responder once the sequence runs out. */
export function inSequence(first: Responder, ...rest: Responder[]): Responder {
  let next = first;
  let index = 0;
  return (request) => {
    const respond = next;
    next = rest[index++] ?? next;
    return respond(request);
  };
}

/** Deliver a response on the test clock unless the request aborts first. */
export function answerAfter(ms: number, respond: Responder): Responder {
  return (request) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => resolve(respond(request)), ms);
      request.signal.addEventListener('abort', () => {
        clearTimeout(timer);
        reject(request.signal.reason);
      });
    });
}
