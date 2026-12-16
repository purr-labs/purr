// How a GitHub refusal the server words (`src/responseErrors.ts`: `sso-required`, `org-restricted`,
// `forbidden`) reads to a person: the SSO message links to its authorization, an org restriction
// offers "Request approval", a forbidden answer names GitHub's detail, and a token's missing
// permission gets its hint. One rendering for every surface that shows such an answer.

import type { ReactNode } from "react";

import { ApiError } from "../api.ts";
import { patHintMessage } from "../lib/patHints.ts";

const REFUSAL_CODES = new Set(["sso-required", "org-restricted", "forbidden"]);

/** Whether `error` is a refusal the server words itself (`ResponseRefusalText` renders it). */
export const isResponseRefusal = (error: unknown): error is ApiError =>
  error instanceof ApiError && error.code !== undefined && REFUSAL_CODES.has(error.code);

/** The refusal's message, with its link or GitHub's detail where the server sent one. */
export const ResponseRefusalText = ({ error }: { error: ApiError }): ReactNode => {
  const { url, detail } = error.payload;
  if (error.code === "sso-required" && typeof url === "string") {
    return (
      <a href={url} target="_blank" rel="noreferrer">
        {error.message}
      </a>
    );
  }
  if (error.code === "org-restricted") {
    return (
      <>
        {error.message}
        {typeof url === "string" ? (
          <>
            {" "}
            <a href={url} target="_blank" rel="noreferrer">
              Request approval
            </a>
            .
          </>
        ) : null}
      </>
    );
  }
  if (error.code === "forbidden" && typeof detail === "string") {
    return `${error.message} — ${detail}`;
  }
  return error.message;
};

/**
 * What a token may be missing, for a refusal (or a not-found) the server attached a PAT hint to;
 * null otherwise.
 */
export const patHintOf = (error: unknown): string | null =>
  error instanceof ApiError &&
  (error.code === "not-found-or-inaccessible" || error.code === "forbidden") &&
  typeof error.payload.hint === "string"
    ? patHintMessage(error.payload.hint)
    : null;
