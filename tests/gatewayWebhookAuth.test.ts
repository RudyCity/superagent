import { describe, it, expect } from "vitest";
import { generateKeyPairSync, createHmac, sign as cryptoSign } from "node:crypto";
import { DiscordAdapter } from "../src/core/gateway/adapters/discordAdapter.js";
import { SlackAdapter } from "../src/core/gateway/adapters/slackAdapter.js";

describe("Discord interaction signature", () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const publicHex = publicKey.export({ type: "spki", format: "der" }).toString("hex");
  const body = JSON.stringify({ type: 2, data: { name: "ask" } });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const makeSignature = (payload: string, ts: string) =>
    cryptoSign(null, Buffer.from(ts + payload), privateKey).toString("hex");

  it("accepts a correctly signed interaction", () => {
    const adapter = new DiscordAdapter({ enabled: true, publicKey: publicHex });
    expect(adapter.verifySignature(body, makeSignature(body, timestamp), timestamp)).toBe(true);
  });

  it("rejects a tampered body", () => {
    const adapter = new DiscordAdapter({ enabled: true, publicKey: publicHex });
    expect(adapter.verifySignature(body + " ", makeSignature(body, timestamp), timestamp)).toBe(false);
  });

  it("fails closed when no public key is configured", () => {
    const adapter = new DiscordAdapter({ enabled: true });
    expect(adapter.verifySignature(body, makeSignature(body, timestamp), timestamp)).toBe(false);
  });

  it("rejects a stale timestamp", () => {
    const adapter = new DiscordAdapter({ enabled: true, publicKey: publicHex });
    const old = String(Math.floor(Date.now() / 1000) - 3600);
    expect(adapter.verifySignature(body, makeSignature(body, old), old)).toBe(false);
  });
});

describe("Slack request signature", () => {
  const secret = "test-signing-secret";
  const body = JSON.stringify({ type: "event_callback", event: { text: "hi" } });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const sign = (payload: string, ts: string, key = secret) =>
    "v0=" + createHmac("sha256", key).update(`v0:${ts}:${payload}`).digest("hex");

  it("accepts a correctly signed request", () => {
    const adapter = new SlackAdapter({ enabled: true, signingSecret: secret });
    expect(adapter.verifySignature(body, sign(body, timestamp), timestamp)).toBe(true);
  });

  it("rejects a wrong secret", () => {
    const adapter = new SlackAdapter({ enabled: true, signingSecret: secret });
    expect(adapter.verifySignature(body, sign(body, timestamp, "other-secret"), timestamp)).toBe(false);
  });

  it("fails closed when no signing secret is configured", () => {
    const adapter = new SlackAdapter({ enabled: true });
    expect(adapter.verifySignature(body, sign(body, timestamp), timestamp)).toBe(false);
  });

  it("rejects a stale timestamp", () => {
    const adapter = new SlackAdapter({ enabled: true, signingSecret: secret });
    const old = String(Math.floor(Date.now() / 1000) - 3600);
    expect(adapter.verifySignature(body, sign(body, old), old)).toBe(false);
  });
});
