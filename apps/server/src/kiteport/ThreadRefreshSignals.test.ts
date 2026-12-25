import { describe, expect, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  getThreadRefreshSignals,
  makeClientFocusReporter,
  trackThreadView,
} from "./ThreadRefreshSignals.ts";

describe("ThreadRefreshSignals", () => {
  it.effect("signals a thread when a client opens it, for that home and thread only", () =>
    Effect.gen(function* () {
      const opened = vi.fn();
      const otherThread = vi.fn();
      const otherHome = vi.fn();
      const signals = getThreadRefreshSignals("/tmp/kiteport-refresh-open");
      const unsubscribe = signals.subscribe("thread-1", opened);
      signals.subscribe("thread-2", otherThread);
      getThreadRefreshSignals("/tmp/kiteport-refresh-other").subscribe("thread-1", otherHome);

      yield* Effect.scoped(trackThreadView("/tmp/kiteport-refresh-open", "thread-1"));
      expect(opened).toHaveBeenCalledOnce();
      expect(otherThread).not.toHaveBeenCalled();
      expect(otherHome).not.toHaveBeenCalled();

      unsubscribe();
      yield* Effect.scoped(trackThreadView("/tmp/kiteport-refresh-open", "thread-1"));
      expect(opened).toHaveBeenCalledOnce();
    }),
  );

  it.effect("signals viewed threads when a window gains focus, not on repeated reports", () =>
    Effect.gen(function* () {
      const home = "/tmp/kiteport-refresh-focus";
      const viewed = vi.fn();
      const notViewed = vi.fn();
      getThreadRefreshSignals(home).subscribe("viewed", viewed);
      getThreadRefreshSignals(home).subscribe("not-viewed", notViewed);
      const reportFocus = makeClientFocusReporter(home);

      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* trackThreadView(home, "viewed");
          viewed.mockClear();
          reportFocus(true);
          reportFocus(true);
          expect(viewed).toHaveBeenCalledTimes(1);
          reportFocus(false);
          expect(viewed).toHaveBeenCalledTimes(1);
          reportFocus(true);
          expect(viewed).toHaveBeenCalledTimes(2);
          // Another connection has its own focus state.
          makeClientFocusReporter(home)(true);
          expect(viewed).toHaveBeenCalledTimes(3);
        }),
      );

      reportFocus(false);
      reportFocus(true);
      expect(viewed).toHaveBeenCalledTimes(3);
      expect(notViewed).not.toHaveBeenCalled();
    }),
  );
});
