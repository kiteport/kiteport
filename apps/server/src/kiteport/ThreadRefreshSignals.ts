// oxlint-disable effecttsgo/node-builtin-import -- plain signal registry resolves home paths for the per-home registry
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";

/**
 * Tells open cloud sessions that a T3 client opened their thread or brought its window to the
 * front. Only `KITEPORT_SESSION_SCOPE=owned` sessions listen; `shared` ones are live already.
 */
export class ThreadRefreshSignals {
  private readonly viewers = new Map<string, number>();
  private readonly listeners = new Map<string, Set<() => void>>();

  /** Listen for refresh requests for one thread. Returns an unsubscribe function. */
  subscribe(threadId: string, listener: () => void): () => void {
    const listeners = this.listeners.get(threadId) ?? new Set<() => void>();
    this.listeners.set(threadId, listeners);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0 && this.listeners.get(threadId) === listeners) {
        this.listeners.delete(threadId);
      }
    };
  }

  /** A client opened the thread. Returns a function to call when it leaves. */
  threadOpened(threadId: string): () => void {
    this.viewers.set(threadId, (this.viewers.get(threadId) ?? 0) + 1);
    this.notify(threadId);
    return () => {
      const remaining = (this.viewers.get(threadId) ?? 1) - 1;
      if (remaining > 0) this.viewers.set(threadId, remaining);
      else this.viewers.delete(threadId);
    };
  }

  /** A client window came to the front: refresh the threads that are open in a client. */
  clientFocused(): void {
    for (const threadId of this.viewers.keys()) this.notify(threadId);
  }

  private notify(threadId: string): void {
    for (const listener of this.listeners.get(threadId) ?? []) listener();
  }
}

const registries = new Map<string, ThreadRefreshSignals>();

/** One signal registry per Kiteport home in this process. */
export function getThreadRefreshSignals(homeDir: string): ThreadRefreshSignals {
  const key = NodePath.resolve(homeDir);
  let signals = registries.get(key);
  if (signals === undefined) {
    signals = new ThreadRefreshSignals();
    registries.set(key, signals);
  }
  return signals;
}

/** Counts a client viewing the thread until the enclosing scope closes. */
export const trackThreadView = (
  homeDir: string,
  threadId: string,
): Effect.Effect<void, never, Scope.Scope> =>
  Effect.acquireRelease(
    Effect.sync(() => getThreadRefreshSignals(homeDir).threadOpened(threadId)),
    (leave) => Effect.sync(leave),
  ).pipe(Effect.asVoid);

/** Reports one connection's focus. Clients repeat their state as a heartbeat; only a gain counts. */
export function makeClientFocusReporter(homeDir: string): (focused: boolean) => void {
  let wasFocused = false;
  return (focused) => {
    const gained = focused && !wasFocused;
    wasFocused = focused;
    if (gained) getThreadRefreshSignals(homeDir).clientFocused();
  };
}
