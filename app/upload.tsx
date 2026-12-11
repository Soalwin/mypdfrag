"use client";

import { Upload } from "lucide-react";
import { useState, type FormEvent } from "react";

const errorMessages: Record<string, string> = {
  ACKNOWLEDGEMENT_REQUIRED: "Confirm that the PDF contains no confidential material.",
  PDF_TOO_LARGE: "Choose a PDF no larger than 25 MB.",
  PDF_PAGE_LIMIT: "Choose a PDF with 1 to 300 pages.",
  INVALID_PDF: "Choose a readable, unencrypted PDF with a valid filename.",
  INVALID_MULTIPART: "Select one PDF and try again.",
  PDF_PARSE_TIMEOUT: "The PDF took too long to parse.",
  PDF_PAGE_UNREADABLE: "A page could not be read.",
  PDF_PAGE_TOO_COMPLEX: "A page exceeded the extraction limits.",
  REPLACEMENT_REQUIRED: "A document with this filename already exists.",
  REPLACEMENT_CONFIRMATION_REQUIRED: "Confirm the replacement before uploading.",
  REPLACEMENT_PENDING: "A replacement is already processing.",
  NOT_FOUND: "This document is no longer in your library.",
  UPLOAD_BUSY: "Uploads are busy. Try again shortly.",
  INGESTION_ACTIVE: "Wait for your current document to finish processing.",
  STORAGE_LIMIT: "Your library has reached 10 documents or 250 MB.",
  GEMINI_UNAVAILABLE: "Google's extraction service was unavailable.",
  GEMINI_REQUEST_REJECTED: "Google could not process a page with the configured model.",
  GROQ_UNAVAILABLE: "The extraction service was unavailable.",
  GROQ_REQUEST_REJECTED: "The extraction service could not process a page.",
  EXTRACTION_MISMATCH: "The transcription could not be verified against the PDF.",
  EMBEDDING_MODEL_UNAVAILABLE: "The local embedding model could not load.",
};

export function uploadMessage(code: unknown) {
  return typeof code === "string" && Object.hasOwn(errorMessages, code)
    ? errorMessages[code]
    : "The PDF could not be processed.";
}

export type ReplacementTarget = { id: string; name: string };

export function UploadForm({ replacement, onReplacement, onCancelReplacement, onMutating, onUploaded }: {
  replacement: ReplacementTarget | null;
  onReplacement: (target: ReplacementTarget) => void;
  onCancelReplacement: () => void;
  onMutating: () => void;
  onUploaded: () => void;
}) {
  const [uploading, setUploading] = useState(false);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  async function upload(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    if (data.get("acknowledge") !== "true") {
      setError(uploadMessage("ACKNOWLEDGEMENT_REQUIRED"));
      return;
    }
    setUploading(true);
    setError("");
    setStatus("");
    onMutating();
    try {
      if (replacement) data.set("confirmReplacement", "true");
      const path = replacement ? `/api/documents/${encodeURIComponent(replacement.id)}/versions` : "/api/documents";
      const response = await fetch(path, { method: "POST", body: data });
      if (response.status !== 202) {
        const body = await response.json().catch(() => null);
        if (body?.code === "REPLACEMENT_REQUIRED" && typeof body.documentId === "string") {
          const file = data.get("file");
          if (file instanceof File) {
            onReplacement({ id: body.documentId, name: file.name });
            return;
          }
        }
        setError(uploadMessage(body?.code));
        return;
      }
      form.reset();
      setStatus(replacement ? "Replacement queued for processing." : "PDF queued for processing.");
      onCancelReplacement();
      onUploaded();
    } catch {
      setError("The upload could not reach the server. Refresh the library before retrying.");
    } finally {
      setUploading(false);
    }
  }

  return (
    <form className="upload-form" onSubmit={upload}>
      {replacement && (
        <p role="status"><strong>Replace {replacement.name}</strong><br />
          A successful replacement clears all chat history. The current PDF stays available while the replacement processes.
        </p>
      )}
      <label className="file-label">
        PDF file
        <input type="file" name="file" accept=".pdf,application/pdf" required disabled={uploading} />
      </label>
      <p>Up to 25 MB and 300 pages. Google processes scanned pages and pages with complex layouts.</p>
      <label className="acknowledgement">
        <input type="checkbox" name="acknowledge" value="true" required disabled={uploading} />
        <span>This PDF contains no confidential material.</span>
      </label>
      <button className="primary" type="submit" disabled={uploading}>
        {uploading ? "Validating…" : replacement ? "Confirm replacement" : "Upload PDF"} <Upload size={17} aria-hidden="true" />
      </button>
      {replacement && <button className="quiet document-action" type="button" disabled={uploading} onClick={() => {
        setError("");
        onCancelReplacement();
      }}>Cancel replacement</button>}
      {error && <span className="error" role="alert">{error}</span>}
      {status && <span className="document-status" role="status">{status}</span>}
    </form>
  );
}
