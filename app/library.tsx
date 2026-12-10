"use client";

import { FileText } from "lucide-react";
import { useRef, useState } from "react";
import { z } from "zod";
import { UploadForm, uploadMessage, type ReplacementTarget } from "./upload";

export const documentsSchema = z.object({
  revision: z.number().int().nonnegative(),
  documents: z.array(z.object({
    id: z.string(), name: z.string(), currentVersionId: z.string().nullable(),
    versions: z.array(z.object({
      id: z.string(), status: z.enum(["processing", "ready", "failed"]),
      pageCount: z.number(), processedPages: z.number(),
      error: z.string().nullable(), machineTranscribed: z.boolean(),
    })),
  })),
});

const deletionResult = z.object({ documentId: z.string(), revision: z.number().int().nonnegative() });

export function Library({ data, unavailable, onMutating, onUploaded, onDeleted }: {
  data?: z.infer<typeof documentsSchema>;
  unavailable: boolean;
  onMutating: () => void;
  onUploaded: () => void;
  onDeleted: (documentId: string, revision: number) => void;
}) {
  const [replacement, setReplacement] = useState<ReplacementTarget | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState("");
  const [notice, setNotice] = useState("");
  const uploadArea = useRef<HTMLDivElement>(null);

  async function deleteDocument(id: string) {
    setDeleting(true);
    setDeleteError("");
    setNotice("");
    onMutating();
    try {
      const response = await fetch(`/api/documents/${encodeURIComponent(id)}`, {
        method: "DELETE", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ confirmDeletion: true }),
      });
      if (response.status === 404) {
        setConfirmDelete(null);
        setNotice("This document is no longer in your library.");
        onUploaded();
        return;
      }
      if (!response.ok) throw new Error("Deletion failed");
      const result = deletionResult.parse(await response.json());
      if (result.documentId !== id) throw new Error("Unexpected document");
      if (replacement?.id === id) setReplacement(null);
      setConfirmDelete(null);
      setNotice("Document deleted and chat history cleared.");
      onDeleted(id, result.revision);
    } catch {
      setDeleteError("Could not confirm deletion. Refresh the library before trying again.");
      onUploaded();
    } finally {
      setDeleting(false);
    }
  }

  return (
    <aside className="library">
      <h2><FileText size={18} aria-hidden="true" /> Documents</h2>
      <div ref={uploadArea} tabIndex={-1}>
        <UploadForm replacement={replacement} onReplacement={setReplacement}
          onCancelReplacement={() => setReplacement(null)} onMutating={onMutating} onUploaded={onUploaded} />
      </div>
      {notice && <p role="status">{notice}</p>}
      {!data ? <p>{unavailable ? "Library unavailable." : "Loading documents…"}</p>
        : data.documents.length === 0 ? <p>No documents in your library.</p>
          : <ul>{data.documents.map((doc) => {
            const current = doc.versions.find((version) => version.id === doc.currentVersionId && version.status === "ready");
            const latest = doc.versions.at(-1);
            const pending = latest?.status === "processing" ? latest : null;
            const failed = latest?.status === "failed" ? latest : null;
            return <li key={doc.id} className="document">
              {current ? <a href={`/api/documents/${encodeURIComponent(doc.id)}/versions/${encodeURIComponent(current.id)}/file`}
                target="_blank" rel="noreferrer">{doc.name}</a> : doc.name}
              {current && <small className="document-status">
                Ready · {current.pageCount} {current.pageCount === 1 ? "page" : "pages"}
                {current.machineTranscribed && <span>Includes machine-transcribed pages. Check the PDF against extracted text.</span>}
              </small>}
              {pending && <div className="document-status">
                <span>{current ? "Replacement processing" : "Processing"} · {pending.processedPages} of {pending.pageCount} pages</span>
                <progress value={pending.processedPages} max={pending.pageCount} aria-label={`Processing ${doc.name}`} />
              </div>}
              {failed && <small className="error">{current ? "Replacement failed. " : "Failed. "}{uploadMessage(failed.error)}</small>}
              {confirmDelete === doc.id ? (
                <div className="delete-confirmation">
                  <p>Delete {doc.name} and clear all chat history? Any processing for this PDF will stop.</p>
                  {deleteError && <p className="error" role="alert">{deleteError}</p>}
                  <div className="document-actions">
                    <button className="danger document-action" type="button" disabled={deleting} onClick={() => void deleteDocument(doc.id)}>
                      {deleting ? "Deleting…" : "Confirm deletion"}
                    </button>
                    <button className="quiet document-action" type="button" disabled={deleting} onClick={() => setConfirmDelete(null)}>Cancel</button>
                  </div>
                </div>
              ) : (
                <div className="document-actions">
                  <button className="quiet document-action" type="button" disabled={!!pending || deleting}
                    aria-label={`Replace ${doc.name}`} onClick={() => {
                      setReplacement({ id: doc.id, name: doc.name });
                      uploadArea.current?.focus();
                    }}>Replace</button>
                  <button className="danger document-action" type="button" disabled={deleting}
                    aria-label={`Delete ${doc.name}`} onClick={() => {
                      setDeleteError("");
                      setConfirmDelete(doc.id);
                    }}>Delete</button>
                </div>
              )}
            </li>;
          })}</ul>}
    </aside>
  );
}
