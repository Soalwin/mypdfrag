"use client";

import { ArrowDownRight, ArrowRight, BookOpen, LogOut } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { z } from "zod";
import { Library, documentsSchema } from "./library";
import { Conversation, historySchema } from "./chat";

const sessionSchema = z.object({ user: z.object({ id: z.string(), name: z.string(), email: z.email() }) }).nullable();
const revisionUpdate = z.object({ owner: z.string(), revision: z.number().int().nonnegative() });
type Session = z.infer<typeof sessionSchema>;
type Workspace = { library: z.infer<typeof documentsSchema>; history: z.infer<typeof historySchema> };

async function getSession(signal?: AbortSignal): Promise<Session> {
  const response = await fetch("/api/auth/get-session", { cache: "no-store", signal });
  if (response.status === 401) return null;
  if (!response.ok) throw new Error("Session unavailable");
  return sessionSchema.parse(await response.json());
}

export default function Home() {
  const [session, setSession] = useState<Session>(null);
  const [workspace, setWorkspace] = useState<Workspace | null>(null);
  const [loading, setLoading] = useState(true);
  const [pending, setPending] = useState(false);
  const [signup, setSignup] = useState(false);
  const [error, setError] = useState("");
  const [libraryRefresh, setLibraryRefresh] = useState(0);
  const knownRevision = useRef<z.infer<typeof revisionUpdate> | null>(null);
  const chatRequest = useRef<AbortController | null>(null);
  const channel = useRef<BroadcastChannel | null>(null);
  const owner = session?.user.id;
  const refresh = useCallback(() => setLibraryRefresh((value) => value + 1), []);
  const clearSession = useCallback(() => {
    knownRevision.current = null;
    chatRequest.current?.abort();
    setWorkspace(null);
    setSession(null);
  }, []);

  const observeRevision = useCallback((revision: number, announce: boolean) => {
    if (!owner) return false;
    const previous = knownRevision.current?.owner === owner ? knownRevision.current.revision : -1;
    if (revision < previous) return false;
    if (revision > previous) {
      const update = { owner, revision };
      knownRevision.current = update;
      if (previous >= 0) {
        chatRequest.current?.abort();
        setWorkspace((current) => current && current.history.revision < revision
          ? { ...current, history: { revision, messages: [] } } : current);
      }
      if (announce && previous >= 0) channel.current?.postMessage(update);
    }
    return true;
  }, [owner]);

  useEffect(() => {
    if (!owner || typeof BroadcastChannel === "undefined") return;
    const broadcast = new BroadcastChannel("document-chat-revision");
    channel.current = broadcast;
    broadcast.onmessage = (event: MessageEvent<unknown>) => {
      const parsed = revisionUpdate.safeParse(event.data);
      if (!parsed.success || parsed.data.owner !== owner ||
        (knownRevision.current?.revision ?? -1) >= parsed.data.revision) return;
      if (observeRevision(parsed.data.revision, false)) refresh();
    };
    return () => {
      channel.current = null;
      broadcast.close();
    };
  }, [owner, observeRevision, refresh]);

  useEffect(() => {
    const request = new AbortController();
    getSession(request.signal).then(setSession).catch(() => {
      if (!request.signal.aborted) setError("The server is unavailable. Try refreshing in a moment.");
    }).finally(() => {
      if (!request.signal.aborted) setLoading(false);
    });
    return () => request.abort();
  }, []);

  useEffect(() => {
    if (!owner) return;
    const request = new AbortController();
    let reading = false;
    async function readWorkspace() {
      if (reading || request.signal.aborted) return;
      reading = true;
      try {
        const [library, history] = await Promise.all(["documents", "messages?latest=true"].map((route) =>
          fetch(`/api/${route}`, { cache: "no-store", signal: request.signal })));
        if (request.signal.aborted) return;
        if (library.status === 401 || history.status === 401) {
          clearSession();
          return;
        }
        if (!library.ok || !history.ok) throw new Error("Workspace unavailable");
        const parsed = {
          library: documentsSchema.parse(await library.json()),
          history: historySchema.parse(await history.json()),
        };
        if (request.signal.aborted) return;
        const latest = Math.max(parsed.library.revision, parsed.history.revision);
        if (observeRevision(latest, true) && parsed.library.revision === parsed.history.revision) {
          setWorkspace((previous) => {
            if (previous && previous.history.revision > parsed.history.revision) return previous;
            if (previous?.history.revision === parsed.history.revision &&
              (previous.history.messages.at(-1)?.sequence ?? 0) > (parsed.history.messages.at(-1)?.sequence ?? 0)) {
              return { library: parsed.library, history: previous.history };
            }
            return parsed;
          });
          setError((previous) => previous === "Your workspace could not load. Try refreshing." ? "" : previous);
        }
      } catch {
        if (!request.signal.aborted) setError("Your workspace could not load. Try refreshing.");
      } finally {
        reading = false;
      }
    }
    void readWorkspace();
    const interval = window.setInterval(readWorkspace, 2500);
    window.addEventListener("focus", readWorkspace);
    return () => {
      request.abort();
      window.clearInterval(interval);
      window.removeEventListener("focus", readWorkspace);
    };
  }, [owner, libraryRefresh, observeRevision, clearSession]);

  async function authenticate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const body = {
      email: fields.get("email"),
      password: fields.get("password"),
      ...(signup ? { name: fields.get("name") } : {}),
    };
    setError("");
    setPending(true);
    try {
      const response = await fetch(`/api/auth/${signup ? "sign-up" : "sign-in"}/email`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      if (!response.ok) {
        setError(response.status === 429 ? "Too many attempts. Try again in a minute."
          : response.status >= 500 ? "The server is unavailable. Try again in a moment."
          : signup ? "We couldn’t create your account. Check the details or try signing in."
            : "We couldn’t sign you in. Check your email and password.");
        return;
      }
      const current = await getSession();
      if (!current) throw new Error("Session unavailable");
      setSession(current);
    } catch {
      setError("The server is unavailable. Try again in a moment.");
    } finally {
      setPending(false);
    }
  }

  async function signOut() {
    setError("");
    setPending(true);
    try {
      const response = await fetch("/api/auth/sign-out", { method: "POST" });
      if (!response.ok) throw new Error("Sign-out failed");
      clearSession();
      setSignup(false);
    } catch {
      setError("You couldn’t be signed out. Try again.");
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="shell">
      <header className="topbar">
        <div className="wordmark"><span className="mark"><BookOpen size={18} aria-hidden="true" /></span> Document Chat</div>
        {session && <button className="quiet flex items-center gap-2" onClick={signOut} disabled={pending}>
          <LogOut size={16} aria-hidden="true" /> Sign out
        </button>}
      </header>
      {loading ? <main className="loading" role="status">Opening workspace…</main> : session ? (
        <main className="workspace">
          <Library data={workspace?.library} unavailable={!!error} onMutating={() => chatRequest.current?.abort()}
            onUploaded={refresh} onDeleted={(documentId, revision) => {
              observeRevision(revision, true);
              setWorkspace((previous) => previous ? { ...previous, library: {
                ...previous.library, documents: previous.library.documents.filter((doc) => doc.id !== documentId),
              } } : previous);
              refresh();
            }} />
          <section className="conversation">
            <div className="account">{session.user.email}</div>
            {error && <p className="error" role="alert">{error}</p>}
            <Conversation history={workspace?.history} request={chatRequest}
              hasReady={!!workspace?.library.documents.some((doc) =>
                doc.versions.some(({ id, status }) => id === doc.currentVersionId && status === "ready"))}
              onExchange={(exchange) => {
                if (!observeRevision(exchange.revision, true)) return false;
                setWorkspace((previous) => {
                  if (!previous || previous.history.revision !== exchange.revision) return previous;
                  const byId = new Map([...previous.history.messages, ...exchange.messages].map((message) => [message.id, message]));
                  const messages = [...byId.values()].sort((first, second) => first.sequence - second.sequence).slice(-50);
                  return { ...previous, history: { revision: exchange.revision, messages } };
                });
                return true;
              }}
              onChanged={refresh} onUnauthorized={clearSession} />
          </section>
        </main>
      ) : (
        <main className="welcome">
          <section className="intro">
            <ArrowDownRight className="intro-arrow" size={32} strokeWidth={1.25} aria-hidden="true" />
            <h1>Chat with your<br className="wide-break" /> documents<span>.</span></h1>
            <p>A private workspace for your PDFs and conversations.</p>
          </section>
          <section className="auth-panel" aria-labelledby="auth-heading">
            <h2 id="auth-heading">{signup ? "Create an account" : "Sign in"}</h2>
            <form key={String(signup)} onSubmit={authenticate} className="auth-form">
              {signup && <label>Name<input name="name" autoComplete="name" required maxLength={100} /></label>}
              <label>Email<input name="email" type="email" autoComplete="email" required maxLength={254} /></label>
              <label>Password<input name="password" type="password" autoComplete={signup ? "new-password" : "current-password"} required minLength={signup ? 8 : undefined} maxLength={128} aria-describedby={signup ? "password-note" : undefined} /></label>
              {signup && <small id="password-note">Use at least 8 characters.</small>}
              {error && <p className="error" role="alert">{error}</p>}
              <button className="primary" disabled={pending} type="submit">
                {pending ? "Please wait…" : signup ? "Create account" : "Sign in"} <ArrowRight size={17} aria-hidden="true" />
              </button>
            </form>
            <p className="auth-switch">
              {signup ? "Already have an account?" : "New to Document Chat?"}{" "}
              <button className="quiet" type="button" disabled={pending} onClick={() => { setSignup(!signup); setError(""); }}>
                {signup ? "Sign in" : "Create account"}
              </button>
            </p>
          </section>
        </main>
      )}
    </div>
  );
}
