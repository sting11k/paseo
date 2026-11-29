import pino from "pino";
import { describe, expect, test } from "vitest";

import { PushService } from "./push-service.js";

describe("PushService", () => {
  test("requests high priority for every notification across batches", async () => {
    const requests: Record<string, unknown>[][] = [];
    const sendRequest: typeof fetch = async (_url, init) => {
      const messages = JSON.parse(String(init?.body)) as Record<string, unknown>[];
      requests.push(messages);
      return new Response(
        JSON.stringify({ data: messages.map(() => ({ status: "ok", id: "ticket" })) }),
      );
    };
    const service = new PushService({
      logger: pino({ level: "silent" }),
      revokeToken: () => undefined,
      sendRequest,
    });
    const tokens = Array.from({ length: 101 }, (_, index) => `ExponentPushToken[device-${index}]`);

    await service.sendPush(tokens, {
      title: "Agent finished",
      body: "Done",
      data: { agentId: "agent" },
    });

    expect(requests.map((batch) => batch.length)).toEqual([100, 1]);
    expect(requests.flat()).toEqual(
      tokens.map((token) => ({
        to: token,
        priority: "high",
        title: "Agent finished",
        body: "Done",
        data: { agentId: "agent" },
        sound: "default",
      })),
    );
  });

  function serviceFor(responses: Array<Response | Error>, revoked: string[] = []): PushService {
    const sendRequest: typeof fetch = async () => {
      const next = responses.shift();
      if (!next) throw new Error("no response queued");
      if (next instanceof Error) throw next;
      return next;
    };
    return new PushService({
      logger: pino({ level: "silent" }),
      revokeToken: (token) => revoked.push(token),
      sendRequest,
    });
  }
  const tickets = (data: unknown[]) => new Response(JSON.stringify({ data }), { status: 200 });
  const payload = { title: "1 việc cần bạn", body: "" };

  test("resolves once Expo accepted the push for a device", async () => {
    const revoked: string[] = [];
    const service = serviceFor(
      [tickets([{ status: "error", details: { error: "DeviceNotRegistered" } }, { status: "ok" }])],
      revoked,
    );

    await service.sendPush(["gone", "live"], payload);

    expect(revoked).toEqual(["gone"]);
  });

  test("rejects with why when the push reached no device", async () => {
    await expect(serviceFor([]).sendPush([], payload)).rejects.toThrow("No registered push device");
    await expect(
      serviceFor([
        tickets([{ status: "error", details: { error: "DeviceNotRegistered" } }]),
      ]).sendPush(["gone"], payload),
    ).rejects.toThrow("DeviceNotRegistered");
    await expect(
      serviceFor([new Response("", { status: 503 })]).sendPush(["live"], payload),
    ).rejects.toThrow("Expo push API error 503");
  });
});
