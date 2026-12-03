import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { z } from "zod";
import { decisionAnswer, decisionRef, decisionReply, decisionSubmission } from "./decision.ts";

type Ref = z.infer<typeof decisionRef>;
type Answer = z.infer<typeof decisionAnswer>;

export function decisionStore(bb: BbPluginApi) {
  const db = bb.storage.database();
  db.exec(`CREATE TABLE IF NOT EXISTS story_decision_answers (
    thread_id TEXT NOT NULL, message_id TEXT NOT NULL, fence_index INTEGER NOT NULL,
    answer TEXT NOT NULL, PRIMARY KEY (thread_id, message_id, fence_index)
  )`);
  const where = "thread_id = ? AND message_id = ? AND fence_index = ?";
  const lookup = db.prepare(`SELECT answer FROM story_decision_answers WHERE ${where}`);
  const reserve = db.prepare("INSERT OR IGNORE INTO story_decision_answers (thread_id, message_id, fence_index, answer) VALUES (?, ?, ?, ?)");
  const update = db.prepare(`UPDATE story_decision_answers SET answer = ? WHERE ${where}`);
  const release = db.prepare(`DELETE FROM story_decision_answers WHERE ${where}`);

  function read({ threadId, messageId, index }: Ref): Answer | null {
    const row = lookup.get(threadId, messageId, index) as { answer: string } | undefined;
    return row ? decisionAnswer.parse(JSON.parse(row.answer)) : null;
  }

  async function choose({ threadId, messageId, index, card, selected, weights }: z.infer<typeof decisionSubmission>): Promise<Answer> {
    const ref = { threadId, messageId, index };
    const pending: Answer = { selected, weights, status: "sending" };
    // Two tabs, devices or plugin instances must not dispatch two turns.
    if (!reserve.run(threadId, messageId, index, JSON.stringify(pending)).changes) return read(ref)!;
    try {
      await bb.sdk.threads.send({ threadId, mode: "queue-if-active",
        input: [{ type: "text", mentions: [], text: decisionReply(card, selected, weights) }] });
    } catch (error) {
      release.run(threadId, messageId, index);
      bb.realtime.publish("decision-changed", ref);
      throw error;
    }
    const sent: Answer = { ...pending, status: "sent" };
    update.run(JSON.stringify(sent), threadId, messageId, index);
    bb.realtime.publish("decision-changed", ref);
    return sent;
  }
  return { read, choose };
}
