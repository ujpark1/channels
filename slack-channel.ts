#!/usr/bin/env bun
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { SocketModeClient } from "@slack/socket-mode";
import { WebClient } from "@slack/web-api";

// --- Config -----------------------------------------------------------------
const SLACK_APP_TOKEN = process.env.SLACK_APP_TOKEN!;
const SLACK_BOT_TOKEN = process.env.SLACK_BOT_TOKEN!;
if (!SLACK_APP_TOKEN || !SLACK_BOT_TOKEN) {
  throw new Error("SLACK_APP_TOKEN and SLACK_BOT_TOKEN must be set in .env");
}

// Allowed Slack user IDs. Empty = allow all (for dev/testing).
const ALLOWED_USERS = new Set(
  (process.env.SLACK_ALLOWED_USERS ?? "").split(",").filter(Boolean)
);

// --- Slack clients ----------------------------------------------------------
const slack = new WebClient(SLACK_BOT_TOKEN);
const socketMode = new SocketModeClient({ appToken: SLACK_APP_TOKEN });

// Cache bot's own user ID so we can ignore self-messages
let botUserId: string | undefined;

// --- MCP server -------------------------------------------------------------
const mcp = new Server(
  { name: "slack-channel", version: "0.0.1" },
  {
    capabilities: {
      experimental: { "claude/channel": {} },
      tools: {},
    },
    instructions: [
      'Slack 메시지가 <channel source="slack-channel" channel="..." user="..." user_name="..."> 형태로 도착합니다.',
      "reply tool로 응답하세요. channel 속성값을 channel_id로 전달하세요.",
      "Slack 마크다운(*bold*, _italic_, `code`, ```codeblock```)을 사용하세요.",
      "긴 응답은 섹션별로 나눠서 보기 좋게 포맷하세요.",
    ].join(" "),
  }
);

// --- Reply tool -------------------------------------------------------------
mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "reply",
      description: "Send a message back to a Slack channel or DM",
      inputSchema: {
        type: "object" as const,
        properties: {
          channel_id: {
            type: "string",
            description: "The Slack channel/DM ID to reply in",
          },
          text: {
            type: "string",
            description:
              "The message to send (supports Slack mrkdwn formatting)",
          },
        },
        required: ["channel_id", "text"],
      },
    },
  ],
}));

mcp.setRequestHandler(CallToolRequestSchema, async (req) => {
  if (req.params.name === "reply") {
    const { channel_id, text } = req.params.arguments as {
      channel_id: string;
      text: string;
    };
    await slack.chat.postMessage({ channel: channel_id, text });
    return { content: [{ type: "text" as const, text: "sent" }] };
  }
  throw new Error(`unknown tool: ${req.params.name}`);
});

// --- Connect MCP over stdio -------------------------------------------------
await mcp.connect(new StdioServerTransport());

// --- Slack Socket Mode: listen for messages ---------------------------------
socketMode.on("message", async ({ event, ack }) => {
  await ack();

  // Ignore bot's own messages and message_changed/deleted subtypes
  if (!event.text || event.bot_id || event.subtype) return;
  if (botUserId && event.user === botUserId) return;

  // Sender gating
  if (ALLOWED_USERS.size > 0 && !ALLOWED_USERS.has(event.user)) return;

  // Forward to Claude via channel notification
  await mcp.notification({
    method: "notifications/claude/channel",
    params: {
      content: event.text,
      meta: {
        channel: event.channel,
        user: event.user,
        user_name: event.user_profile?.display_name ?? event.user ?? "unknown",
        thread_ts: event.thread_ts ?? "",
      },
    },
  });
});

// --- Start Socket Mode ------------------------------------------------------
await socketMode.start();

// Fetch bot user ID for self-message filtering
try {
  const auth = await slack.auth.test();
  botUserId = auth.user_id as string;
} catch {
  // non-fatal: worst case we might see our own messages
}
