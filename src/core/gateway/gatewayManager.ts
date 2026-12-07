import fs from "fs";
import path from "path";
import os from "os";
import {
  GatewayChannel,
  GatewayConfig,
  GatewayInboundMessage,
  GatewayOutboundMessage,
  GatewaySessionMapping,
  GatewayStatus
} from "./gatewayTypes.js";
import { WebhookAdapter } from "./adapters/webhookAdapter.js";
import { TelegramAdapter } from "./adapters/telegramAdapter.js";
import { DiscordAdapter } from "./adapters/discordAdapter.js";
import { SlackAdapter } from "./adapters/slackAdapter.js";
import { pluginChannelRegistry, type PluginChannelAdapter } from "./pluginChannels.js";
import { generateSessionId } from "../config.js";

const DEFAULT_CONFIG: GatewayConfig = {
  enabled: true,
  defaultMode: "single",
  defaultWorkspace: process.cwd(),
  channels: {
    webhook: { enabled: true },
    telegram: { enabled: false },
    discord: { enabled: false },
    slack: { enabled: false }
  }
};

type ChannelStats = { messagesReceived: number; messagesSent: number; errors: number };

type BuiltinAdapter = WebhookAdapter | TelegramAdapter | DiscordAdapter | SlackAdapter;

/**
 * A built-in channel's adapter plus the per-channel policy that used to live in
 * `channel === "..."` branches: when it may send and how it authorizes senders.
 */
interface BuiltinChannelEntry {
  label: string;
  adapter: BuiltinAdapter;
  /** Outbound replies are only attempted when the channel is configured to send. */
  canSend(): boolean;
  /** Whitelist check; omitted means every sender is accepted (webhook). */
  authorize?(inbound: GatewayInboundMessage): boolean;
  send(inbound: GatewayInboundMessage, outbound: GatewayOutboundMessage): Promise<unknown>;
}

/** Inbound request whose channel id may also name a plugin-contributed channel. */
export type ChannelInboundRequest = Omit<GatewayInboundMessage, "channel"> & { channel: string };

export class GatewayManager {
  private configPath: string;
  private sessionsPath: string;
  private config: GatewayConfig;
  private sessions: Map<string, GatewaySessionMapping> = new Map();
  private stats: Record<GatewayChannel, { messagesReceived: number; messagesSent: number; errors: number }> = {
    webhook: { messagesReceived: 0, messagesSent: 0, errors: 0 },
    telegram: { messagesReceived: 0, messagesSent: 0, errors: 0 },
    discord: { messagesReceived: 0, messagesSent: 0, errors: 0 },
    slack: { messagesReceived: 0, messagesSent: 0, errors: 0 }
  };

  /** Built-in transports keyed by channel id; plugin channels resolve from `pluginChannelRegistry`. */
  private builtinChannels: Map<string, BuiltinChannelEntry>;

  constructor(customConfigDir?: string) {
    const baseDir = customConfigDir || path.join(os.homedir(), ".superagent-r");
    this.configPath = path.join(baseDir, "gateway-config.json");
    this.sessionsPath = path.join(baseDir, "gateway-sessions.json");
    this.config = this.loadConfig();
    this.loadSessions();
    this.builtinChannels = this.createBuiltinChannels();
  }

  private createBuiltinChannels(): Map<string, BuiltinChannelEntry> {
    const webhook = new WebhookAdapter(this.config.channels.webhook);
    const telegram = new TelegramAdapter(this.config.channels.telegram);
    const discord = new DiscordAdapter(this.config.channels.discord);
    const slack = new SlackAdapter(this.config.channels.slack);

    return new Map<string, BuiltinChannelEntry>([
      [
        "webhook",
        {
          label: "Webhook",
          adapter: webhook,
          canSend: () => true,
          send: async (inbound, outbound) => {
            if (inbound.replyCallbackUrl) await webhook.sendReply(inbound.replyCallbackUrl, outbound);
          }
        }
      ],
      [
        "telegram",
        {
          label: "Telegram",
          adapter: telegram,
          canSend: () => Boolean(this.config.channels.telegram.botToken),
          authorize: (inbound) => telegram.isUserAllowed(inbound.senderId),
          send: async (_inbound, outbound) => telegram.sendReply(outbound.recipientId, outbound.text)
        }
      ],
      [
        "discord",
        {
          label: "Discord",
          adapter: discord,
          canSend: () => Boolean(this.config.channels.discord.botToken || this.config.channels.discord.webhookUrl),
          authorize: (inbound) => discord.isUserAllowed(inbound.senderId),
          send: async (_inbound, outbound) => discord.sendReply(outbound.recipientId, outbound.text)
        }
      ],
      [
        "slack",
        {
          label: "Slack",
          adapter: slack,
          canSend: () => Boolean(this.config.channels.slack.botToken),
          authorize: (inbound) => slack.isUserAllowed(inbound.senderName || inbound.senderId),
          send: async (_inbound, outbound) => slack.sendReply(outbound.recipientId, outbound.text)
        }
      ]
    ]);
  }

  public getConfig(): GatewayConfig {
    return JSON.parse(JSON.stringify(this.config));
  }

  public updateConfig(newConfig: Partial<GatewayConfig>): GatewayConfig {
    this.config = {
      ...this.config,
      ...newConfig,
      channels: {
        ...this.config.channels,
        ...(newConfig.channels || {})
      }
    };
    this.saveConfig();
    this.builtinChannels = this.createBuiltinChannels();

    return this.getConfig();
  }

  public getStatus(): GatewayStatus {
    return {
      enabled: this.config.enabled,
      channels: {
        webhook: {
          ...this.stats.webhook,
          enabled: this.config.channels.webhook.enabled,
          configured: true
        },
        telegram: {
          ...this.stats.telegram,
          enabled: this.config.channels.telegram.enabled,
          configured: Boolean(this.config.channels.telegram.botToken)
        },
        discord: {
          ...this.stats.discord,
          enabled: this.config.channels.discord.enabled,
          configured: Boolean(this.config.channels.discord.botToken || this.config.channels.discord.webhookUrl)
        },
        slack: {
          ...this.stats.slack,
          enabled: this.config.channels.slack.enabled,
          configured: Boolean(this.config.channels.slack.botToken)
        }
      },
      totalMessagesReceived: Object.values(this.stats).reduce((acc, s) => acc + s.messagesReceived, 0),
      totalMessagesSent: Object.values(this.stats).reduce((acc, s) => acc + s.messagesSent, 0),
      totalErrors: Object.values(this.stats).reduce((acc, s) => acc + s.errors, 0)
    };
  }

  public getAdapter(channel: "webhook"): WebhookAdapter;
  public getAdapter(channel: "telegram"): TelegramAdapter;
  public getAdapter(channel: "discord"): DiscordAdapter;
  public getAdapter(channel: "slack"): SlackAdapter;
  public getAdapter(channel: GatewayChannel): any;
  /** Resolve a plugin-contributed channel id from the registry. */
  public getAdapter(channel: string): any;
  public getAdapter(channel: string): any {
    const builtin = this.builtinChannels.get(channel);
    if (builtin) return builtin.adapter;

    const pluginAdapter = this.pluginChannelAdapter(channel);
    if (pluginAdapter) return pluginAdapter;

    throw new Error(`Gateway channel "${channel}" is not registered.`);
  }

  private pluginChannelAdapter(channel: string): PluginChannelAdapter | undefined {
    return pluginChannelRegistry.adapters().find((adapter) => adapter.id === channel);
  }

  private channelStats(channel: string): ChannelStats {
    const stats = this.stats as Record<string, ChannelStats>;
    if (!stats[channel]) stats[channel] = { messagesReceived: 0, messagesSent: 0, errors: 0 };
    return stats[channel];
  }

  private errorOutbound(
    channel: string,
    inbound: ChannelInboundRequest,
    text: string,
    sessionFallback: string
  ): GatewayOutboundMessage {
    return {
      channel: channel as GatewayChannel,
      recipientId: inbound.senderId,
      sessionId: inbound.sessionId || sessionFallback,
      text,
      status: "error"
    };
  }

  public getOrCreateSession(channel: GatewayChannel, senderId: string, workspaceOverride?: string): GatewaySessionMapping {
    const key = `${channel}:${senderId}`;
    let mapping = this.sessions.get(key);
    const targetWorkspace = workspaceOverride || this.config.channels[channel]?.defaultWorkspace || this.config.defaultWorkspace;

    if (!mapping) {
      mapping = {
        channel,
        senderId,
        sessionId: generateSessionId(),
        workspace: targetWorkspace,
        lastActive: Date.now()
      };
      this.sessions.set(key, mapping);
      this.saveSessions();
    } else {
      mapping.lastActive = Date.now();
      if (workspaceOverride && mapping.workspace !== workspaceOverride) {
        mapping.workspace = workspaceOverride;
        this.saveSessions();
      }
    }
    return mapping;
  }

  public async processInbound(
    inbound: ChannelInboundRequest,
    runner: (inbound: GatewayInboundMessage, session: GatewaySessionMapping) => Promise<string>
  ): Promise<GatewayOutboundMessage> {
    const channelId = String(inbound.channel);
    const stats = this.channelStats(channelId);
    stats.messagesReceived++;

    if (!this.config.enabled) {
      stats.errors++;
      return this.errorOutbound(inbound.channel, inbound, "Gateway is currently disabled by administrator.", "unknown");
    }

    // Built-in channels resolve from the adapter map; plugin channels come from the registry.
    const builtin = this.builtinChannels.get(channelId);
    const pluginAdapter = builtin ? undefined : this.pluginChannelAdapter(channelId);
    if (!builtin && !pluginAdapter) {
      stats.errors++;
      return this.errorOutbound(inbound.channel, inbound, `Gateway channel "${channelId}" is not registered.`, "unknown");
    }

    if (builtin) {
      const channelConfig = this.config.channels[channelId as GatewayChannel];
      if (!channelConfig || !channelConfig.enabled) {
        stats.errors++;
        return this.errorOutbound(inbound.channel, inbound, `Gateway channel "${channelId}" is currently disabled.`, "unknown");
      }
    }

    // Sender authorization is owned by the channel adapter so plugin channels keep their own policy.
    const label = builtin ? builtin.label : pluginAdapter!.label;
    const isAllowed = builtin
      ? builtin.authorize
        ? builtin.authorize(inbound as GatewayInboundMessage)
        : true
      : pluginAdapter!.isUserAllowed(inbound.senderId);
    if (!isAllowed) {
      stats.errors++;
      return this.errorOutbound(
        inbound.channel,
        inbound,
        `Access denied: your ${label} user ID is not authorized.`,
        "unauthorized"
      );
    }

    const session = this.getOrCreateSession(inbound.channel as GatewayChannel, inbound.senderId, inbound.workspace);
    inbound.sessionId = session.sessionId;

    try {
      const responseText = await runner(inbound as GatewayInboundMessage, session);
      const outbound: GatewayOutboundMessage = {
        channel: inbound.channel as GatewayChannel,
        recipientId: inbound.senderId,
        sessionId: session.sessionId,
        text: responseText,
        status: "success"
      };

      // Send reply via the resolved adapter if the channel is configured for outbound.
      await this.dispatchOutboundReply(inbound, outbound);

      stats.messagesSent++;
      return outbound;
    } catch (err: any) {
      stats.errors++;
      const errorMessage = err.message || String(err);
      const errorOutbound = this.errorOutbound(
        inbound.channel,
        inbound,
        `Error processing request: ${errorMessage}`,
        session.sessionId
      );
      await this.dispatchOutboundReply(inbound, errorOutbound);
      return errorOutbound;
    }
  }

  private async dispatchOutboundReply(
    inbound: ChannelInboundRequest,
    outbound: GatewayOutboundMessage
  ): Promise<void> {
    try {
      const channelId = String(outbound.channel);
      const builtin = this.builtinChannels.get(channelId);
      if (builtin) {
        if (builtin.canSend()) await builtin.send(inbound as GatewayInboundMessage, outbound);
        return;
      }
      // Plugin channels own their transport; like built-ins, a failed send stays best-effort.
      await this.pluginChannelAdapter(channelId)?.sendReply(outbound.recipientId, outbound.text);
    } catch {
      // Ignore background outbound dispatch failure
    }
  }

  private loadConfig(): GatewayConfig {
    try {
      if (fs.existsSync(this.configPath)) {
        const raw = fs.readFileSync(this.configPath, "utf-8");
        const parsed = JSON.parse(raw);
        return {
          ...DEFAULT_CONFIG,
          ...parsed,
          channels: {
            ...DEFAULT_CONFIG.channels,
            ...(parsed.channels || {})
          }
        };
      }
    } catch {}
    return JSON.parse(JSON.stringify(DEFAULT_CONFIG));
  }

  private saveConfig(): void {
    try {
      const dir = path.dirname(this.configPath);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(this.configPath, JSON.stringify(this.config, null, 2), "utf-8");
    } catch {}
  }

  private loadSessions(): void {
    try {
      if (fs.existsSync(this.sessionsPath)) {
        const raw = fs.readFileSync(this.sessionsPath, "utf-8");
        const data: GatewaySessionMapping[] = JSON.parse(raw);
        if (Array.isArray(data)) {
          for (const item of data) {
            this.sessions.set(`${item.channel}:${item.senderId}`, item);
          }
        }
      }
    } catch {}
  }

  private saveSessions(): void {
    try {
      const dir = path.dirname(this.sessionsPath);
      fs.mkdirSync(dir, { recursive: true });
      const list = Array.from(this.sessions.values());
      fs.writeFileSync(this.sessionsPath, JSON.stringify(list, null, 2), "utf-8");
    } catch {}
  }
}

export const gatewayManager = new GatewayManager();
