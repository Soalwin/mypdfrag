"use client";

import { ArrowDownRight, ArrowRight, BookOpen, FileText, LogOut } from "lucide-react";
import { useEffect, useState, type FormEvent } from "react";
import { z } from "zod";
import { UploadForm, uploadMessage } from "./upload";
import { Conversation, historySchema } from "./chat";

const sessionSchema = z.object({ user: z.object({ name: z.string(), email: z.email() }) }).nullable();
const documentsSchema = z.object({
  revision: z.number(),
  documents: z.array(z.object({
    id: z.string(), name: z.string(), currentVersionId: z.string().nullable(),
    versions: z.array(z.object({
      id: z.string(), status: z.enum(["processing", "ready", "failed"]),
      pageCount: z.number(), processedPages: z.number(),
      error: z.string().nullable(), machineTranscribed: z.boolean(),
    })),
  })),
});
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
    if (!session) return;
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
          setSession(null);
          setWorkspace(null);
          return;
        }
        if (!library.ok || !history.ok) throw new Error("Workspace unavailable");
        const parsed = {
          library: documentsSchema.parse(await library.json()),
          history: historySchema.parse(await history.json()),
        };
        if (!request.signal.aborted && parsed.library.revision === parsed.history.revision) {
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
  }, [session, libraryRefresh]);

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
      setWorkspace(null);
      setSession(null);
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
          <aside className="library">
            <h2><FileText size={18} aria-hidden="true" /> Documents</h2>
            <UploadForm onUploaded={() => setLibraryRefresh((value) => value + 1)} />
            {!workspace ? <p>{error ? "Library unavailable." : "Loading documents…"}</p>
              : workspace.library.documents.length === 0 ? <p>No documents in your library.</p>
                : <ul>{workspace.library.documents.map((doc) => {
                  const current = doc.versions.find((version) => version.id === doc.currentVersionId && version.status === "ready");
                  const version = current ?? doc.versions.at(-1);
                  return <li key={doc.id} className="document">
                    {current ? <a href={`/api/documents/${encodeURIComponent(doc.id)}/versions/${encodeURIComponent(current.id)}/file`} target="_blank" rel="noreferrer">{doc.name}</a> : doc.name}
                    {version?.status === "processing" && <div className="document-status">
                      <span>Processing · {version.processedPages} of {version.pageCount} pages</span>
                      <progress value={version.processedPages} max={version.pageCount} aria-label={`Processing ${doc.name}`} />
                    </div>}
                    {version?.status === "failed" && <small className="error">Failed. {uploadMessage(version.error)}</small>}
                    {version?.status === "ready" && <small className="document-status">
                      Ready · {version.pageCount} {version.pageCount === 1 ? "page" : "pages"}
                      {version.machineTranscribed && <span>Includes machine-transcribed pages. Check the PDF against extracted text.</span>}
                    </small>}
                  </li>;
                })}</ul>}
          </aside>
          <section className="conversation">
            <div className="account">{session.user.email}</div>
            {error && <p className="error" role="alert">{error}</p>}
            <Conversation history={workspace?.history}
              hasReady={!!workspace?.library.documents.some((doc) =>
                doc.versions.some(({ id, status }) => id === doc.currentVersionId && status === "ready"))}
              onExchange={(exchange) => {
                setWorkspace((previous) => {
                  if (!previous || previous.history.revision !== exchange.revision) return previous;
                  const byId = new Map([...previous.history.messages, ...exchange.messages].map((message) => [message.id, message]));
                  const messages = [...byId.values()].sort((first, second) => first.sequence - second.sequence).slice(-50);
                  return { ...previous, history: { revision: exchange.revision, messages } };
                });
              }}
              onChanged={() => setLibraryRefresh((value) => value + 1)}
              onUnauthorized={() => { setWorkspace(null); setSession(null); }} />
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
