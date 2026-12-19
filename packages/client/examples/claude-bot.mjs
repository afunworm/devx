// A /dev/x bot that answers with Claude. Setup: README.md, "Bots".
//   DEVX_TOKEN      from /bots create <name> in the chat
//   ANTHROPIC_API_KEY  or sign in on this machine with: ant auth login
// Everything the bot is sent, and the recent messages it may see in that conversation, goes to Anthropic's API.
import Anthropic from "@anthropic-ai/sdk";
import { Bot } from "devx/bot";

const claude = new Anthropic();
const bot = new Bot();

const SYSTEM = `You are a helpful assistant in a company's internal terminal chat.
Each message starts with the name of the person who wrote it. Answer the last one; don't start with your own name.
The window is narrow: keep answers short. You can use Markdown: bold, lists, code blocks, links and small tables with 2 to 4 short columns. No HTML and no images.`;

bot.onMessage(async (msg) => {
  const history = await msg.history(30);
  while (history[0]?.mine) history.shift(); // a conversation with Claude starts with a person

  const stream = claude.beta.messages.stream({
    model: process.env.CLAUDE_MODEL ?? "claude-opus-5-5",
    max_tokens: 16000,
    thinking: { type: "adaptive", display: "summarized" }, // the summary is shown live; leave this line out to keep it private
    output_config: { effort: "low" }, // quick answers; "medium" or "high" for harder questions
    // If the model declines for safety reasons, the API tries again with the model Anthropic recommends for that case.
    betas: ["server-side-fallback-2026-07-01"],
    fallbacks: "default",
    system: SYSTEM,
    messages: history.map((m) => (m.mine ? { role: "assistant", content: m.text } : { role: "user", content: `${m.from}: ${m.text}` })),
  });

  // Live in the chat while it works: first its thinking, then the answer as it's written.
  let thinking = "";
  let writing = "";
  for await (const event of stream) {
    if (event.type !== "content_block_delta") continue;
    if (event.delta.type === "thinking_delta") thinking += event.delta.thinking;
    else if (event.delta.type === "text_delta") writing += event.delta.text;
    else continue;
    if (writing) msg.writing(writing);
    else msg.progress(thinking);
  }
  const response = await stream.finalMessage();

  if (response.stop_reason === "refusal") return msg.reply("Sorry, I can't help with that.");
  const answer = response.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("");
  await msg.reply(answer || "Sorry, I have no answer to that.");
});

await bot.start();
