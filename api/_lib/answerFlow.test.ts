import { test } from "node:test";
import assert from "node:assert/strict";
import { buildAnswerBlocks } from "./answerFlow.js";

test("buildAnswerBlocks caps the packed question in the button value at ~1900 chars", () => {
  const longQuestion = "q".repeat(3000);
  const blocks = buildAnswerBlocks(longQuestion, "an answer", true);
  const actionsBlock = blocks.find((b) => b.type === "actions") as any;
  const value = actionsBlock.elements[0].value as string;
  assert.ok(value.length <= 1900);
});

test("buildAnswerBlocks includes the question and chunked answer body", () => {
  const blocks = buildAnswerBlocks("what is X?", "X is a thing.", true);
  const text = JSON.stringify(blocks);
  assert.ok(text.includes("what is X?"));
  assert.ok(text.includes("X is a thing."));
});

test("buildAnswerBlocks still includes feedback buttons for an uncovered answer", () => {
  const blocks = buildAnswerBlocks("obscure question", "not covered", false);
  assert.ok(blocks.some((b) => b.type === "actions"));
});

test("buildAnswerBlocks keeps every section within Slack's 3000-char limit for a long question", () => {
  const blocks = buildAnswerBlocks("q".repeat(4558), "a\n   \n" + "b".repeat(5000), true);
  const sections = blocks.filter((b) => b.type === "section") as any[];
  assert.ok(sections.every((b) => b.text.text.length <= 3000 && b.text.text.trim().length > 0));
  assert.ok(sections[0].text.text.endsWith("…*"));
});
