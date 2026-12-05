// Minimal slices of Discord's interaction payloads that this bot reads.

export const InteractionType = { PING: 1, APPLICATION_COMMAND: 2 } as const;
export const ResponseType = { PONG: 1, CHANNEL_MESSAGE: 4, DEFERRED_CHANNEL_MESSAGE: 5 } as const;
export const MessageFlags = { EPHEMERAL: 64 } as const;

export interface Attachment {
  id: string;
  filename: string;
  content_type?: string;
  size: number;
  url: string;
  proxy_url: string;
  width?: number;
  height?: number;
}

export interface DiscordMessage {
  id: string;
  content: string;
  author: { id: string; username: string };
  attachments: Attachment[];
}

export interface CommandOption {
  name: string;
  type: number;
  value?: string | number | boolean;
}

export interface Interaction {
  id: string;
  type: number;
  token: string;
  application_id: string;
  member?: { user: { id: string; username: string } };
  user?: { id: string; username: string };
  data?: {
    name: string;
    type: number;
    options?: CommandOption[];
    target_id?: string;
    resolved?: {
      attachments?: Record<string, Attachment>;
      messages?: Record<string, DiscordMessage>;
    };
  };
}

export const invoker = (i: Interaction) => i.member?.user ?? i.user;
