// Command definitions, registered once with scripts/register-commands.ts.

const STRING = 3, ATTACHMENT = 11;
const CHAT_INPUT = 1, MESSAGE = 3;
// Usable in servers, in DMs with the bot, and in private channels.
const everywhere = { integration_types: [0, 1], contexts: [0, 1, 2] };

export const COMMANDS = [
  {
    name: "log", type: CHAT_INPUT, ...everywhere,
    description: "Log a meal from a photo, a note, or both",
    options: [
      { name: "photo", description: "Photo of the meal", type: ATTACHMENT, required: false },
      { name: "note", description: "Anything the photo doesn't show, e.g. 'half eaten, no dressing, lunch yesterday'", type: STRING, required: false },
    ],
  },
  {
    name: "ask", type: CHAT_INPUT, ...everywhere,
    description: "Chat about your meals, or correct one (e.g. 'that burrito was a small')",
    options: [{ name: "message", description: "What you want to ask or change", type: STRING, required: true }],
  },
  {
    name: "today", type: CHAT_INPUT, ...everywhere,
    description: "Show what you've logged today (or another day)",
    options: [{ name: "date", description: "YYYY-MM-DD, 'yesterday', or leave empty for today", type: STRING, required: false }],
  },
  { name: "forget", type: CHAT_INPUT, ...everywhere, description: "Clear the bot's memory of your /ask conversation" },
  // Right-click (or long-press) a message with a photo > Apps > Log meal
  { name: "Log meal", type: MESSAGE, ...everywhere },
];
