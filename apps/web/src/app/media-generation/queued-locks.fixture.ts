/** 同名的锁排队，还没轮到时可以取消，和浏览器一样。 */
function queuedLocks() {
  const last = new Map<string, Promise<unknown>>();
  return {
    request: async <T>(name: string, { signal }: { signal: AbortSignal }, work: () => Promise<T>): Promise<T> => {
      signal.throwIfAborted();
      const before = last.get(name);
      let release!: () => void;
      last.set(name, Promise.all([before, new Promise<void>(resolve => (release = resolve))]));
      try {
        const cancelled = new Promise<never>((_resolve, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason))
        );
        await Promise.race([before, cancelled]);
        return await work();
      } finally {
        release();
      }
    }
  };
}
/** 没有人拿着任何锁。关掉页面时浏览器会放开它拿着的。 */
export const freeLocks = () => Object.defineProperty(navigator, 'locks', { value: queuedLocks(), configurable: true });
