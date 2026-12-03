import crypto from "node:crypto";
import { GatewayInboundMessage, GatewayOutboundMessage, SlackChannelConfig } from "../gatewayTypes.js";

const SIGNATURE_MAX_AGE_MS = 5 * 60 * 1000;

export class SlackAdapter {
  constructor(private config: SlackChannelConfig) {}

  /**
   * Verifies Slack's `v0` request signature. Fails closed when no signing
   * secret is configured so an unauthenticated webhook cannot execute prompts.
   */
  public verifySignature(rawBody: string, signature?: string, timestamp?: string): boolean {
    const secret = (this.config.signingSecret || "").trim();
    if (!secret || !signature || !timestamp) return false;
    const ts = Number(timestamp);
    if (!Number.isFinite(ts) || Math.abs(Date.now() - ts * 1000) > SIGNATURE_MAX_AGE_MS) return false;
    const expected = "v0=" + crypto
      .createHmac("sha256", secret)
      .update(`v0:${timestamp}:${rawBody}`)
      .digest("hex");
    const a = Buffer.from(signature);
    const b = Buffer.from(expected);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  public isUserAllowed(userId: string): boolean {
    if (!this.config.allowedUserIds || this.config.allowedUserIds.length === 0) {
      return true;
    }
    return this.config.allowedUserIds.includes(String(userId));
  }

  public handleUrlVerification(payload: any): { challenge: string } | null {
    if (payload?.type === "url_verification" && payload?.challenge) {
      return { challenge: payload.challenge };
    }
    return null;
  }

  public parseInbound(payload: any): GatewayInboundMessage | null {
    if (payload?.type !== "event_callback" || !payload.event) {
      return null;
    }

    const event = payload.event;
    // Prevent bot self-reply loops
    if (event.bot_id || event.subtype === "bot_message") {
      return null;
    }

    const text = String(event.text || "").trim();
    if (!text) {
      return null;
    }

    const channelId = String(event.channel || "");
    const userId = String(event.user || channelId);
    const messageId = String(event.client_msg_id || event.ts || `slack_${Date.now()}`);

    return {
      channel: "slack",
      channelMessageId: messageId,
      senderId: channelId,
      senderName: userId,
      text,
      workspace: this.config.defaultWorkspace,
      rawPayload: payload
    };
  }

  public async sendReply(channelId: string, text: string): Promise<boolean> {
    if (!this.config.botToken) {
      return false;
    }

    try {
      const res = await fetch("https://slack.com/api/chat.postMessage", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${this.config.botToken}`
        },
        body: JSON.stringify({
          channel: channelId,
          text
        })
      });

      const data = await res.json().catch(() => ({}));
      return res.ok && (data as any)?.ok === true;
    } catch {
      return false;
    }
  }
}
