// oxlint-disable t3code/no-real-time-wait-in-tests, effecttsgo/global-timers -- async coordinator tests observe a held request with a tiny wait
import { describe, expect, it } from "@effect/vitest";
import { ClaudeCloudClient } from "@kiteport/claude-cloud";

import {
  ClientConnectionCoordinator,
  formatClientGateTransition,
  type ClientGateTransition,
} from "./ClientConnectionCoordinator.ts";

class FakeGate {
  pauseCalls = 0;
  resumeCalls = 0;
  private paused = false;

  pause(): void {
    this.paused = true;
    this.pauseCalls += 1;
  }

  resume(): void {
    this.paused = false;
    this.resumeCalls += 1;
  }

  get isPaused(): boolean {
    return this.paused;
  }
}

const waitMicrotasks = () => new Promise((resolve) => setTimeout(resolve, 5));

describe("ClientConnectionCoordinator", () => {
  it("pauses at zero clients, resumes on connect and pauses on disconnect", () => {
    const gate = new FakeGate();
    const transitions: Array<ClientGateTransition> = [];
    const coordinator = new ClientConnectionCoordinator({
      gate,
      now: () => 1_234,
      onTransition: (transition) => transitions.push(transition),
    });

    expect(coordinator.paused).toBe(true);
    expect(gate.isPaused).toBe(true);
    expect(gate.pauseCalls).toBe(1);
    expect(transitions).toHaveLength(1);
    expect(transitions[0]).toMatchObject({
      connectedClients: 0,
      paused: true,
      previousPaused: false,
      gateEnabled: true,
      at: 1_234,
    });
    expect(formatClientGateTransition(transitions[0]!)).toBe(
      "Claude API traffic paused (0 T3 clients connected)",
    );

    const resumed = coordinator.clientConnected();
    expect(resumed).toMatchObject({
      connectedClients: 1,
      paused: false,
      previousPaused: true,
    });
    expect(gate.isPaused).toBe(false);
    expect(gate.resumeCalls).toBe(1);
    expect(formatClientGateTransition(resumed!)).toBe(
      "Claude API traffic resumed (1 T3 client connected)",
    );

    // A second client keeps the gate unpaused without another transition.
    expect(coordinator.clientConnected()).toBeUndefined();
    expect(coordinator.connectedClients).toBe(2);
    expect(coordinator.clientDisconnected()).toBeUndefined();
    expect(coordinator.connectedClients).toBe(1);

    const pausedAgain = coordinator.clientDisconnected();
    expect(pausedAgain).toMatchObject({
      connectedClients: 0,
      paused: true,
      previousPaused: false,
    });
    expect(gate.isPaused).toBe(true);
    expect(gate.pauseCalls).toBe(2);
    expect(transitions).toHaveLength(3);

    // A stray disconnect cannot drive the count negative or emit another transition.
    expect(coordinator.clientDisconnected()).toBeUndefined();
    expect(coordinator.connectedClients).toBe(0);

    // Log payloads carry state and counts only, never credentials.
    const logs = transitions.map(formatClientGateTransition).join("\n");
    expect(logs).not.toMatch(/token|bearer|secret|cookie|authorization/i);
  });

  it("stays unpaused until a server attaches its gate, keeping CLI traffic open", () => {
    const coordinator = new ClientConnectionCoordinator();
    expect(coordinator.paused).toBe(false);
    expect(coordinator.clientConnected()).toBeUndefined();

    const gate = new FakeGate();
    // One client is already connected, so attaching keeps the gate unpaused.
    expect(coordinator.attachGate(gate)).toBeUndefined();
    expect(gate.isPaused).toBe(false);

    const paused = coordinator.clientDisconnected();
    expect(paused?.paused).toBe(true);
    expect(gate.isPaused).toBe(true);

    coordinator.detachGate(gate);
    expect(coordinator.paused).toBe(false);
    expect(coordinator.enabled).toBe(false);
  });

  it("holds client requests at zero clients and releases them on connect, then pauses again", async () => {
    let now = 0;
    let fetchCalls = 0;
    const client = new ClaudeCloudClient({
      transport: "ios",
      deviceId: "device-test",
      storePath: ":memory:",
      tokenProvider: () => ({ token: "token-test", organizationUuid: "org-test" }),
      fetch: (async () => {
        fetchCalls += 1;
        return new Response(JSON.stringify({ data: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }) as typeof fetch,
      now: () => now,
      sleep: async (ms) => {
        now += ms;
      },
      minSpacingMs: 0,
    });
    const coordinator = new ClientConnectionCoordinator({ gate: client, now: () => now });

    expect(client.isPaused).toBe(true);
    expect(coordinator.paused).toBe(true);

    let firstSettled = false;
    const firstPending = client.listSessions().then((result) => {
      firstSettled = true;
      return result;
    });
    await waitMicrotasks();
    expect(firstSettled).toBe(false);
    expect(fetchCalls).toBe(0);

    coordinator.clientConnected();
    await firstPending;
    expect(firstSettled).toBe(true);
    expect(fetchCalls).toBe(1);

    coordinator.clientDisconnected();
    expect(client.isPaused).toBe(true);
    let secondSettled = false;
    const secondPending = client.listSessions({ fresh: true }).then((result) => {
      secondSettled = true;
      return result;
    });
    await waitMicrotasks();
    expect(secondSettled).toBe(false);
    expect(fetchCalls).toBe(1);

    coordinator.clientConnected();
    await secondPending;
    expect(secondSettled).toBe(true);
    expect(fetchCalls).toBe(2);

    coordinator.detachGate(client);
    client.close();
  });

  it("exposes the gateway pause state through the client API", () => {
    const client = new ClaudeCloudClient({
      transport: "ios",
      deviceId: "device-test",
      tokenProvider: () => ({ token: "token-test" }),
      fetch: (async () => new Response("{}")) as typeof fetch,
    });
    expect(client.isPaused).toBe(false);
    client.pause();
    expect(client.isPaused).toBe(true);
    expect(client.stats().paused).toBe(true);
    client.resume();
    expect(client.isPaused).toBe(false);
    expect(client.stats().paused).toBe(false);
  });
});
