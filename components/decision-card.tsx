import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useRpc, useRealtime, type ExperimentalCodeFenceRendererProps } from "@get-bb/plugin-sdk/app";
import { decisionSchema, weightedScores, type Card } from "../lib/decision";
import type { rpcContract } from "../server";
import { Button } from "./ui/button";

const strings = {
  en: { criterion: "Criterion", weight: "Weight", total: "Weighted score", leading: "Leading", tied: "Tied", noWeights: "Give a criterion some weight to compare the options.", choose: "Choose", chosen: "Selected", waiting: "Sending…", failed: "Couldn’t send. Choose again to retry.", pros: "Advantages", cons: "Drawbacks", details: "Advantages and drawbacks", range: "Scores 0–5. Adjust the weights to compare options.", weights: "Weights" },
  ru: { criterion: "Критерий", weight: "Вес", total: "Итог с учётом весов", leading: "Лидирует", tied: "Поровну", noWeights: "Задайте вес хотя бы одному критерию для сравнения.", choose: "Выбрать", chosen: "Выбрано", waiting: "Отправляем…", failed: "Не удалось отправить. Нажмите на вариант ещё раз.", pros: "Плюсы", cons: "Минусы", details: "Плюсы и минусы", range: "Оценки от 0 до 5. Меняйте веса, чтобы сравнить варианты.", weights: "Веса" },
} as const;

export function SlicemapDecision({ code, status, message, index, Original }: ExperimentalCodeFenceRendererProps) {
  const card = useMemo(() => {
    if (status !== "closed" || code.length > 20000) return null;
    try {
      const result = decisionSchema.safeParse(JSON.parse(code));
      return result.success ? result.data : null;
    } catch { return null; }
  }, [code, status]);
  if (!card || !message.threadId) return <Original />;
  const key = `slicemap:decision:${message.threadId}:${message.id}:${index}`;
  return <Decision key={key} card={card} storageKey={key} threadId={message.threadId} messageId={message.id} index={index} />;
}

// Keep unsent weights in this tab. The submitted answer belongs to the thread in bb.
function readDraft(key: string, count: number): number[] {
  try {
    const values: unknown = JSON.parse(sessionStorage.getItem(key) || "null");
    if (Array.isArray(values) && values.length === count
      && values.every(n => Number.isInteger(n) && n >= 0 && n <= 5)) return values;
  } catch { /* Storage is optional. */ }
  return Array<number>(count).fill(1);
}

function Decision({ card, storageKey, threadId, messageId, index }: {
  card: Card; storageKey: string; threadId: string; messageId: string; index: number;
}) {
  const rpc = useRpc<typeof rpcContract>();
  const ref = useMemo(() => ({ threadId, messageId, index }), [threadId, messageId, index]);
  const [answer, setAnswer] = useState<{ selected: number; weights: number[]; status: "sending" | "sent" } | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState(false);
  const readVersion = useRef(0);
  const read = useCallback(async () => {
    const version = ++readVersion.current;
    try {
      const current = await rpc.call("decision_state", ref);
      if (version === readVersion.current) { setAnswer(current); setLoaded(true); setLoadError(false); }
    } catch { if (version === readVersion.current) setLoadError(true); }
  }, [ref, rpc]);
  useEffect(() => { void read(); return () => { readVersion.current++; }; }, [read]);
  useRealtime("decision-changed", (payload) => {
    const event = payload as Partial<typeof ref> | null;
    if (event?.threadId === threadId && event.messageId === messageId && event.index === index) void read();
  });
  const t = strings[card.lang];
  const criteria = card.criteria ?? [];
  const [draft, setDraft] = useState(() => readDraft(storageKey, criteria.length));
  const [sending, setSending] = useState(false);
  const [failed, setFailed] = useState(false);
  const locked = useRef(false);
  const disabled = !loaded || loadError || sending || answer !== null;
  const weights = answer?.weights ?? draft;
  const { weightSum, totals, formatted } = weightedScores(card, weights);
  const max = Math.max(...totals);
  const leaders = card.options.filter((_, i) => totals[i] === max).map(o => o.label);

  function changeWeight(index: number, delta: number) {
    const next = draft.map((n, i) => i === index ? Math.min(5, Math.max(0, n + delta)) : n);
    setDraft(next);
    try { sessionStorage.setItem(storageKey, JSON.stringify(next)); } catch { /* Also works without persistence. */ }
  }

  async function choose(selected: number) {
    if (locked.current || disabled) return;
    locked.current = true;
    setSending(true);
    setFailed(false);
    try {
      const result = await rpc.call("choose_decision", { ...ref, selected, weights, card });
      readVersion.current++;
      setAnswer(result);
    } catch {
      setFailed(true);
      await read();
    } finally { locked.current = false; setSending(false); }
  }

  return <section aria-label={card.question} lang={card.lang} className="my-3 min-w-0 space-y-4 rounded-xl border bg-card p-4 text-card-foreground">
    <h3 className="font-semibold">{card.question}</h3>
    {card.options.some(o => o.detail) && <ul className="divide-y">
      {card.options.map(o => <li key={o.label} className="py-2"><strong>{o.label}</strong>{o.detail && <p className="m-0 text-muted-foreground">{o.detail}</p>}</li>)}
    </ul>}
    {criteria.length > 0 && <>
      <p className="text-sm text-muted-foreground">{t.range}</p>
      <div className="max-w-full overflow-x-auto"><table className="w-full text-start text-sm">
        <thead><tr><th scope="col" className="p-2 text-start">{t.criterion}</th><th scope="col">{t.weight}</th>
          {card.options.map(o => <th className="min-w-20 p-2" scope="col" key={o.label}>{o.label}</th>)}</tr></thead>
        <tbody>{criteria.map((c, i) => <tr key={c} className="border-t">
          <th scope="row" className="p-2 text-start font-normal">{c}</th>
          <td className="p-1 text-center"><div className="inline-flex items-center gap-1">
            <Button type="button" size="sm" variant="outline" aria-label={`${c} −1`}
              disabled={disabled || weights[i] === 0} onClick={() => changeWeight(i, -1)}>−</Button>
            <span className="w-5 tabular-nums">{weights[i]}</span>
            <Button type="button" size="sm" variant="outline" aria-label={`${c} +1`}
              disabled={disabled || weights[i] === 5} onClick={() => changeWeight(i, 1)}>+</Button>
          </div></td>
          {card.options.map(o => <td key={o.label} className="p-2 text-center tabular-nums">{o.scores![i]}</td>)}</tr>)}</tbody>
        <tfoot><tr className="border-t font-semibold"><th scope="row" colSpan={2} className="p-2 text-start">{t.total}</th>
          {formatted.map((score, i) => <td key={i} className="text-center tabular-nums">{score}</td>)}</tr></tfoot>
      </table></div>
      <p aria-live="polite" className="text-sm">{weightSum ? `${leaders.length > 1 ? t.tied : t.leading}: ${leaders.join(", ")}` : t.noWeights}</p>
    </>}
    {card.options.some(o => o.pros?.length || o.cons?.length) && <details>
      <summary className="cursor-pointer text-sm">{t.details}</summary>
      {card.options.filter(o => o.pros?.length || o.cons?.length).map(o => <div key={o.label} className="mt-2 text-sm"><strong>{o.label}</strong>
        {!!o.pros?.length && <p>{t.pros}: {o.pros.join(" · ")}</p>}
        {!!o.cons?.length && <p>{t.cons}: {o.cons.join(" · ")}</p>}</div>)}
    </details>}
    <div className="flex flex-wrap gap-2">{card.options.map((o, i) => <Button
      type="button" variant={answer?.selected === i ? "default" : "outline"} className="h-auto whitespace-normal" disabled={disabled}
      onClick={() => void choose(i)} key={o.label}>{answer?.selected === i ? t.chosen : t.choose} · {o.label}</Button>)}</div>
    {sending && <p role="status">{t.waiting}</p>}
    {!sending && answer?.status === "sending" && <p role="status">{card.lang === "ru" ? "Доставка ещё не подтверждена. Проверьте сообщения треда." : "Delivery is unconfirmed. Check the thread for your reply."}</p>}
    {loadError && <Button type="button" variant="outline" onClick={() => void read()}>{card.lang === "ru" ? "Повторить загрузку" : "Retry loading"}</Button>}
    {failed && <p role="alert">{t.failed}</p>}
  </section>;
}
