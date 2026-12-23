// oxlint-disable effecttsgo/node-builtin-import -- plain coordinator resolves home paths for the per-home registry
import * as NodePath from "node:path";

/** The pause gate surface of ClaudeCloudGateway / ClaudeCloudClient. */
export interface PauseResumeGate {
  pause(): void;
  resume(): void;
  readonly isPaused: boolean;
}

export interface ClientGateState {
  readonly connectedClients: number;
  readonly paused: boolean;
  readonly gateEnabled: boolean;
}

export interface ClientGateTransition extends ClientGateState {
  readonly previousPaused: boolean;
  readonly at: number;
}

export type ClientGateListener = (state: ClientGateState) => void;

export interface ClientConnectionCoordinatorOptions {
  readonly gate?: PauseResumeGate;
  readonly now?: () => number;
  readonly onTransition?: (transition: ClientGateTransition) => void;
}

/**
 * Pauses all Claude API traffic while no T3 client is connected and resumes it on the first
 * connection. The coordinator owns the connected-socket count and is a no-op for traffic gates
 * until a server attaches its gateway (CLI commands keep using an unpaused runtime).
 */
export class ClientConnectionCoordinator {
  private readonly now: () => number;
  private readonly onTransition: ((transition: ClientGateTransition) => void) | undefined;
  private readonly listeners = new Set<ClientGateListener>();
  private gate: PauseResumeGate | undefined;
  private gateEnabled = false;
  private clients = 0;
  private pausedState = false;

  constructor(options: ClientConnectionCoordinatorOptions = {}) {
    this.now = options.now ?? Date.now;
    this.onTransition = options.onTransition;
    if (options.gate !== undefined) this.attachGate(options.gate);
  }

  get connectedClients(): number {
    return this.clients;
  }

  get paused(): boolean {
    return this.pausedState;
  }

  get enabled(): boolean {
    return this.gateEnabled;
  }

  snapshot(): ClientGateState {
    return {
      connectedClients: this.clients,
      paused: this.pausedState,
      gateEnabled: this.gateEnabled,
    };
  }

  /** Attach the server's gateway and sync its paused state with the current client count. */
  attachGate(gate: PauseResumeGate): ClientGateTransition | undefined {
    this.gate = gate;
    this.gateEnabled = true;
    return this.syncPauseState();
  }

  /** Stop gating traffic (for runtime shutdown in tests or embedded callers). */
  detachGate(gate?: PauseResumeGate): void {
    if (this.gate === undefined || (gate !== undefined && this.gate !== gate)) return;
    this.gate = undefined;
    this.gateEnabled = false;
    this.pausedState = false;
    this.notify();
  }

  clientConnected(): ClientGateTransition | undefined {
    this.clients += 1;
    return this.syncPauseState();
  }

  clientDisconnected(): ClientGateTransition | undefined {
    this.clients = Math.max(0, this.clients - 1);
    return this.syncPauseState();
  }

  /** Subscribe to count/state changes. Returns an unsubscribe function. */
  subscribe(listener: ClientGateListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private syncPauseState(): ClientGateTransition | undefined {
    const desiredPaused = this.gateEnabled && this.clients === 0;
    const previousPaused = this.pausedState;
    this.pausedState = desiredPaused;
    if (this.gate !== undefined) {
      if (desiredPaused && !this.gate.isPaused) {
        this.gate.pause();
      } else if (!desiredPaused && this.gate.isPaused) {
        this.gate.resume();
      }
    }
    const state = this.snapshot();
    const transition: ClientGateTransition | undefined =
      desiredPaused !== previousPaused
        ? {
            ...state,
            previousPaused,
            at: this.now(),
          }
        : undefined;
    if (transition !== undefined) this.onTransition?.(transition);
    for (const listener of this.listeners) listener(state);
    return transition;
  }

  private notify(): void {
    const state = this.snapshot();
    for (const listener of this.listeners) listener(state);
  }
}

/** Human-readable pause/resume log line: counts and state only, never credentials. */
export function formatClientGateTransition(transition: ClientGateTransition): string {
  const clients = `${transition.connectedClients} T3 client${transition.connectedClients === 1 ? "" : "s"} connected`;
  return transition.paused
    ? `Claude API traffic paused (${clients})`
    : `Claude API traffic resumed (${clients})`;
}

const coordinators = new Map<string, ClientConnectionCoordinator>();

/** One connection coordinator per Kiteport home in this process. */
export function getClientConnectionCoordinator(homeDir: string): ClientConnectionCoordinator {
  const key = NodePath.resolve(homeDir);
  let coordinator = coordinators.get(key);
  if (coordinator === undefined) {
    coordinator = new ClientConnectionCoordinator();
    coordinators.set(key, coordinator);
  }
  return coordinator;
}

export function recordT3ClientConnected(homeDir: string): ClientGateTransition | undefined {
  return getClientConnectionCoordinator(homeDir).clientConnected();
}

export function recordT3ClientDisconnected(homeDir: string): ClientGateTransition | undefined {
  return getClientConnectionCoordinator(homeDir).clientDisconnected();
}
