// Runs work that must finish within a time limit, and fails if it does not.
//
// AbortSignal.timeout() is not enough: once an answer has started, garbage
// collection can discard that signal, and then nothing ends the wait. Here the
// timer itself ends it. Cancelling the work only closes the connection, so the
// limit holds even if the cancel is ignored.
export async function withTimeLimit<T>(limitMs: number, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const tooLate = new DOMException("no full answer within the time limit", "TimeoutError");
  const canceller = new AbortController();
  const began = performance.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(tooLate), limitMs);
  });
  try {
    const result = await Promise.race([work(canceller.signal), limit]);
    // A busy process can run its timers late, so check the clock as well.
    if (performance.now() - began >= limitMs) throw tooLate;
    return result;
  } finally {
    clearTimeout(timer);
    canceller.abort(tooLate); // also drops any part of an answer nobody read
  }
}
