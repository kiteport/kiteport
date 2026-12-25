import type { CloudEventEnvelope } from "@kiteport/claude-cloud";

/** The run state the query runner keeps for one open cloud session. */
export interface CloudRunState {
  workerStatus: string;
  settled: boolean;
}

export interface OwnedSessionFollowOptions {
  readonly run: CloudRunState;
  /** How long a finished session is still followed after its last event or refresh trigger. */
  readonly settleMs: number;
  /** True while a control request still waits for its reply. */
  readonly hasPendingReplies: () => boolean;
  /** The session went idle: stop its stream or poller. */
  readonly onIdle: () => void;
}

const countBackgroundTasks = (tasks: unknown): number =>
  Array.isArray(tasks)
    ? tasks.filter(
        // Ambient tasks are watchers, not work a run waits for.
        (task) =>
          task !== null && typeof task === "object" && Reflect.get(task, "ambient") !== true,
      ).length
    : 0;

/**
 * `KITEPORT_SESSION_SCOPE=owned`: decides when an open cloud session needs no more requests. The
 * settle window after a run catches a queued message or the turn a finished background task starts.
 */
export class OwnedSessionFollow {
  private readonly options: OwnedSessionFollowOptions;
  private backgroundTasks = 0;
  private windowOpen = true;
  private closed = false;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(options: OwnedSessionFollowOptions) {
    this.options = options;
  }

  get idle(): boolean {
    return (
      !this.windowOpen &&
      this.options.run.settled &&
      this.backgroundTasks === 0 &&
      !this.options.hasPendingReplies()
    );
  }

  /** Update the run state from a stored or live event. */
  observe(event: CloudEventEnvelope): void {
    const { run } = this.options;
    const { type, subtype } = event.payload;
    if (type === "result") {
      run.workerStatus = "idle";
      run.settled = true;
    } else if (
      (type === "system" && subtype === "init") ||
      // A prompt starts a run before the worker reports it; a cold VM can take a while.
      (type === "user" && event.source === "client")
    ) {
      run.workerStatus = "running";
      run.settled = false;
    } else if (type === "system" && subtype === "background_tasks_changed") {
      this.backgroundTasks = countBackgroundTasks(event.payload.tasks);
    }
  }

  /** Follow the session for at least one more settle window. */
  touch(): void {
    if (this.closed) return;
    this.windowOpen = true;
    clearTimeout(this.timer);
    // oxlint-disable-next-line effecttsgo/global-timers -- plain settle window next to the runner's promise-based stream
    this.timer = setTimeout(() => {
      this.windowOpen = false;
      if (this.idle) this.options.onIdle();
    }, this.options.settleMs);
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.timer);
  }
}
