import test from "node:test";
import assert from "node:assert/strict";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { decisionStore } from "../lib/decision-store.ts";

test("two simultaneous answers to one message dispatch one turn and retain the original choice", async t => {
  let finish!: () => void;
  let calls = 0;
  const sent = new Promise<void>(resolve => { finish = resolve; });
  const { bb, harness } = createFakePluginHost({ pluginId: "slicemap", sdk: { threads: {
    send: async () => { calls++; await sent; return { status: "accepted" }; },
  } } });
  t.after(() => harness.lifecycle.dispose());
  const firstView = decisionStore(bb);
  const secondView = decisionStore(bb);
  const ref = { threadId: "thread", messageId: "message", index: 0 };
  const card = { lang: "en" as const, question: "First story?", options: [{ label: "Import" }, { label: "Export" }] };
  const first = firstView.choose({ ...ref, card, selected: 0, weights: [] });
  assert.deepEqual(await secondView.choose({ ...ref, card, selected: 1, weights: [] }), { selected: 0, weights: [], status: "sending" });
  finish();
  assert.equal((await first).status, "sent");
  assert.deepEqual(secondView.read(ref), { selected: 0, weights: [], status: "sent" });
  assert.equal((await secondView.choose({ ...ref, card, selected: 1, weights: [] })).selected, 0);
  assert.equal(calls, 1);
  assert.equal(firstView.read({ ...ref, index: 1 }), null);
});
