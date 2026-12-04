/**
 * One on-chain task at a time per agent wallet, per server instance, so two runs (or a run and a
 * withdrawal) never race for the same nonce or the same balance.
 */
const queues = new Map<string, Promise<unknown>>();

export function withAgentLock<T>(address: string, task: () => Promise<T>): Promise<T> {
  const key = address.toLowerCase();
  const next = (queues.get(key) ?? Promise.resolve()).then(task, task);
  const tail = next.catch(() => undefined);
  queues.set(key, tail);
  void tail.then(() => {
    if (queues.get(key) === tail) queues.delete(key);
  });
  return next;
}
