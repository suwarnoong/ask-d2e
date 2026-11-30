import { chunkText, toSlackMrkdwn, type Block } from "../../src/shared/slackBlocks.js";
import { hasKbCitation } from "../../src/kb/repoResolution.js";
import { answerQuestion } from "./answer.js";
import { maybeStartSelfHeal } from "./selfHeal.js";
import { postMessage, type Turn } from "./slackApi.js";
import type { LoadedImages } from "./slackImages.js";

// Slack rejects a section over 3000 chars with invalid_blocks; the asker already sees the full question.
const QUESTION_HEADER_MAX = 300;

export const SHOW_TECHNICAL = "show_technical";
export const SHOW_SIMPLE = "show_simple";
// Slack's cap on a button value, which carries the other version of the answer.
const MAX_BUTTON_VALUE = 2000;

export interface AnswerToggle {
  action: typeof SHOW_TECHNICAL | typeof SHOW_SIMPLE;
  other: string;
}

// The one place answer messages are built — shared by @mention, DM, thread follow-up, /ask and
// the technical/simple toggle, so all render identically (question header, chunked answer,
// optional toggle, 👍/👎 buttons). The toggle's value holds the other version, so switching is a
// single chat.update with no model call.
export function buildAnswerBlocks(question: string, answerText: string, covered: boolean, toggle?: AnswerToggle): Block[] {
  let shown = toSlackMrkdwn(answerText);
  const other = toggle ? toSlackMrkdwn(toggle.other) : "";
  let toggleButton: unknown[] = [];
  if (toggle && other.trim()) {
    if (other.length <= MAX_BUTTON_VALUE) {
      const label = toggle.action === SHOW_TECHNICAL ? "🔧 Show technical details" : "↩ Show simple answer";
      toggleButton = [{ type: "button", text: { type: "plain_text", text: label }, action_id: toggle.action, value: other }];
    } else if (toggle.action === SHOW_TECHNICAL) {
      shown = `${shown}\n\n*Technical details*\n${other}`;
    }
  }
  const chunks = chunkText(shown);
  const packedValue = question.slice(0, 1900);
  const oneLine = question.replace(/\s+/g, " ").trim();
  const header = oneLine.length > QUESTION_HEADER_MAX ? `${oneLine.slice(0, QUESTION_HEADER_MAX)}…` : oneLine;

  return [
    { type: "section", text: { type: "mrkdwn", text: `*Q: ${header}*` } },
    ...chunks.filter((c) => c.trim()).map((c): Block => ({ type: "section", text: { type: "mrkdwn", text: c } })),
    {
      type: "actions",
      elements: [
        ...toggleButton,
        { type: "button", text: { type: "plain_text", text: "👍" }, action_id: "feedback_up", value: packedValue },
        { type: "button", text: { type: "plain_text", text: "👎" }, action_id: "feedback_down", value: packedValue },
      ],
    },
  ];
}

function technicalToggle(technical: string | undefined): AnswerToggle | undefined {
  return technical ? { action: SHOW_TECHNICAL, other: technical } : undefined;
}

export interface AnswerFlowArgs {
  botToken: string;
  channel: string;
  question: string;
  history: Turn[];
  // Existing thread to reply in (an @mention's thread, or a DM message). Undefined for /ask,
  // which has no parent message — the "Looking that up..." ack becomes the thread parent instead.
  parentThreadTs?: string;
  // /ask only: if the bot isn't a member of the channel, chat.postMessage fails, so deliver via
  // response_url instead (which works regardless of membership). @mention/DM never need this.
  responseUrlFallback?: string;
  attachments?: LoadedImages;
}

// The single shared answer flow for every entry point: post a "Looking that up..." ack, generate
// the answer, post it (as a real bot-owned message so 👍/👎 can be confirmed in place), and
// self-heal only on a genuine, uncited miss.
export async function answerInThread(args: AnswerFlowArgs): Promise<void> {
  const { botToken, channel, question, history, parentThreadTs, responseUrlFallback, attachments } = args;
  const shownQuestion = question || (attachments?.images.length || attachments?.failed ? "(image)" : question);

  let ackTs: string;
  try {
    ackTs = await postMessage({ botToken, channel, text: "Looking that up...", thread_ts: parentThreadTs });
  } catch (err) {
    // Bot isn't in the channel (chat.postMessage → channel_not_found). /ask can still deliver
    // via response_url; other entry points can't reach here (they require channel membership).
    if (!responseUrlFallback) throw err;
    const result = await answerQuestion(question, history, undefined, undefined, attachments);
    const blocks = buildAnswerBlocks(shownQuestion, result.text, result.covered, technicalToggle(result.technical));
    await fetch(responseUrlFallback, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ response_type: "in_channel", blocks, text: result.text }),
    });
    if (question && !result.covered && !hasKbCitation(`${result.text}\n${result.technical ?? ""}`)) {
      await maybeStartSelfHeal({ question, respondViaResponseUrl: responseUrlFallback });
    }
    return;
  }

  // Reply in the existing thread if there is one; otherwise thread the answer under our ack.
  const threadTs = parentThreadTs ?? ackTs;
  const result = await answerQuestion(question, history, undefined, undefined, attachments);
  const blocks = buildAnswerBlocks(shownQuestion, result.text, result.covered, technicalToggle(result.technical));
  await postMessage({ botToken, channel, text: result.text, blocks, thread_ts: threadTs });

  if (question && !result.covered && !hasKbCitation(`${result.text}\n${result.technical ?? ""}`)) {
    await maybeStartSelfHeal({ question, slackChannel: channel, slackThreadTs: threadTs });
  }
}
