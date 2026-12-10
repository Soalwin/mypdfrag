"use client";

import { ArrowUp, ExternalLink, MessageSquareText, X } from "lucide-react";
import { useEffect, useRef, useState, type FormEvent, type RefObject } from "react";
import { z } from "zod";

const sourceSchema = z.object({
  chunkId: z.string(), quote: z.string(), claimIndex: z.number().int().nullable(),
  extractionMethod: z.string(), documentName: z.string(), page: z.number().int().positive(),
  url: z.string().regex(/^\/api\/documents\/[^/#?]+\/versions\/[^/#?]+\/file#page=[1-9]\d*$/u),
});
export const historySchema = z.object({
  revision: z.number().int().nonnegative(),
  messages: z.array(z.object({
    id: z.string(), role: z.enum(["user", "assistant"]), content: z.string(), sequence: z.number(),
    claims: z.array(z.string()).nullable(), sources: z.array(sourceSchema),
  })),
});
export type History = z.infer<typeof historySchema>;
type Source = z.infer<typeof sourceSchema>;

export function Conversation({
  history, hasReady, request, onExchange, onChanged, onUnauthorized,
}: {
  history?: History;
  hasReady: boolean;
  request: RefObject<AbortController | null>;
  onExchange: (exchange: History) => boolean;
  onChanged: () => void;
  onUnauthorized: () => void;
}) {
  const [question, setQuestion] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [source, setSource] = useState<{ revision: number; messageId: string; index: number; citation: Source } | null>(null);
  const tail = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLElement>(null);
  const revision = history?.revision;
  const lastSequence = history?.messages.at(-1)?.sequence;
  const citation = source?.revision === revision ? source?.citation : null;
  useEffect(() => () => request.current?.abort(), [revision, request]);
  useEffect(() => { if (lastSequence || busy) tail.current?.scrollIntoView({ block: "nearest" }); }, [lastSequence, busy]);
  useEffect(() => { if (citation) panel.current?.focus(); }, [citation]);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!question.trim() || request.current || revision === undefined) return;
    const running = new AbortController();
    request.current = running;
    setBusy(true);
    setError("");
    try {
      const response = await fetch("/api/messages", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ question: question.trim() }), signal: running.signal,
      });
      if (running.signal.aborted) return;
      if (response.status === 401) {
        onUnauthorized();
      } else if (response.status === 409) {
        setError("Your library changed while the answer was being checked. Ask again to use the current documents.");
        onChanged();
      } else if (response.status === 429) {
        setError("An answer is already in progress. Try again in a moment.");
      } else if (!response.ok) {
        const retry = Number(response.headers.get("Retry-After"));
        setError(retry > 0 ? `The answer service is busy. Try again in about ${retry} seconds.`
          : "The answer service is unavailable right now. Try again in a moment.");
      } else {
        const exchange = historySchema.parse(await response.json());
        if (running.signal.aborted) return;
        if (onExchange(exchange)) setQuestion("");
      }
    } catch {
      if (!running.signal.aborted) setError("The answer service is unavailable right now. Try again in a moment.");
    } finally {
      if (request.current === running) request.current = null;
      setBusy(false);
    }
  }

  return (
    <div className={citation ? "chat-layout has-source" : "chat-layout"}>
      <div className="chat-main">
        {history?.messages.length ? (
          <ol className="history" aria-label="Chat history">
            {history.messages.map((message) => {
              const links = (claimIndex: number | null) => message.sources.map((item, index) =>
                item.claimIndex === claimIndex && (
                  <button className="citation-number" key={index} type="button" aria-controls="source-panel"
                    aria-label={`Source ${index + 1}, ${item.documentName}, page ${item.page}`}
                    aria-pressed={!!citation && source?.messageId === message.id && source.index === index}
                    onClick={() => setSource({ revision: history.revision, messageId: message.id, index, citation: item })}>{index + 1}</button>
                ));
              return (
                <li className={message.role === "user" ? "question-message" : "answer-message"} key={message.id}>
                  <strong>{message.role === "assistant" ? "Document Chat" : "You"}</strong>
                  {message.claims?.length ? message.claims.map((claim, index) => (
                    <p key={index}>{claim} <span className="citation-list">{links(index)}</span></p>
                  )) : <p>{message.content} <span className="citation-list">{links(null)}</span></p>}
                </li>
              );
            })}
          </ol>
        ) : (
          <div className="empty">
            <span className="empty-icon"><MessageSquareText aria-hidden="true" size={25} /></span>
            <h1>Ask about your PDFs</h1>
            <p>{hasReady ? "Choose a question your documents can answer. Sources link to the original PDF pages."
              : "Upload a PDF and wait for it to be ready before asking a question."}</p>
          </div>
        )}
        {busy && <p className="chat-notice" role="status">Finding sources and checking the answer…</p>}
        {error && <p className="chat-notice error" role="alert">{error}</p>}
        <div ref={tail} />
        <form className="chat-form" onSubmit={submit}>
          <label htmlFor="chat-question">Your question</label>
          <div className="chat-input">
            <textarea id="chat-question" maxLength={2000} rows={2} value={question}
              onChange={(event) => setQuestion(event.target.value)} disabled={!hasReady || busy}
              placeholder={hasReady ? "Ask something about your documents…" : "Waiting for a ready PDF"} required />
            <button type="submit" className="primary" disabled={!hasReady || !question.trim() || busy} aria-label="Send question">
              <ArrowUp size={18} aria-hidden="true" />
            </button>
          </div>
        </form>
      </div>
      {citation && (
        <aside className="source-panel" id="source-panel" ref={panel} tabIndex={-1} aria-labelledby="source-title">
          <div className="source-heading">
            <h2 id="source-title">Source</h2>
            <button type="button" className="quiet" onClick={() => setSource(null)} aria-label="Close source"><X size={18} /></button>
          </div>
          <strong>{citation.documentName}</strong>
          <p>Page {citation.page} · Extracted text</p>
          <blockquote>{citation.quote}</blockquote>
          {citation.extractionMethod !== "local" && <p>Machine-transcribed page. Check the original PDF for accuracy.</p>}
          <a href={citation.url} target="_blank" rel="noreferrer">Open PDF page <ExternalLink size={14} aria-hidden="true" /></a>
        </aside>
      )}
    </div>
  );
}
