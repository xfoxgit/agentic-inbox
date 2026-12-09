// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

/**
 * Shared email helpers to eliminate duplication across API routes, MCP, and agent.
 *
 * Includes: DO stub helpers, sender validation, message-ID generation,
 * threading, HTML utilities, and tool-logic (getFullEmail / getFullThread).
 */
import type { MailboxDO } from "../durableObject";
import type { EmailFull } from "./schemas";
import { Folders } from "../../shared/folders";
import type { Env } from "../types";
import { formatQuotedDate } from "../../shared/dates";
import { escapeHtml, stripHtmlToText } from "../../shared/html";

// `escapeHtml` and `stripHtmlToText` now live in shared/html so the browser and
// the Worker use one hardened implementation. Re-exported here because
// existing modules (and ai.ts) import them from this file.
export { escapeHtml, stripHtmlToText };

// ── DO Stub ────────────────────────────────────────────────────────

/**
 * Resolve a MailboxDO stub from a mailbox email address.
 * Replaces the repeated 3-line ns.idFromName / ns.get pattern.
 */
export function getMailboxStub(
	env: Env,
	mailboxId: string,
): DurableObjectStub<MailboxDO> {
	const ns = env.MAILBOX;
	const id = ns.idFromName(mailboxId);
	return ns.get(id);
}

// ── Mailbox Listing ────────────────────────────────────────────────

/**
 * List all mailboxes from R2 bucket metadata.
 */
export async function listMailboxes(
	bucket: R2Bucket,
): Promise<{ id: string; email: string }[]> {
	const list = await bucket.list({ prefix: "mailboxes/" });
	return list.objects.map((obj) => {
		const id = obj.key.replace("mailboxes/", "").replace(".json", "");
		return { id, email: id };
	});
}

// ── Mailbox Sender Identity ────────────────────────────────────────

/**
 * Resolve the display name configured for a mailbox (`settings.fromName`).
 *
 * Returns null when the mailbox has no settings object, no name, or a name that
 * is just the address again. Never throws — callers fall back to the bare
 * address, which is always valid.
 */
export async function getMailboxFromName(
	env: Env,
	mailboxId: string,
): Promise<string | null> {
	const email = mailboxId.toLowerCase();
	try {
		const obj = await env.BUCKET.get(`mailboxes/${email}.json`);
		if (!obj) return null;
		const settings = (await obj.json()) as { fromName?: unknown };
		const name =
			typeof settings.fromName === "string" ? settings.fromName.trim() : "";
		if (!name || name === email) return null;
		return name;
	} catch {
		// Malformed settings JSON shouldn't stop us from sending mail.
		return null;
	}
}

/**
 * Build the `from` field for an outgoing email, preserving the mailbox's
 * configured display name so agent/MCP sends are attributed the same way as
 * sends composed in the UI. Falls back to the bare address.
 */
export async function resolveFromIdentity(
	env: Env,
	mailboxId: string,
): Promise<string | { email: string; name: string }> {
	const email = mailboxId.toLowerCase();
	const name = await getMailboxFromName(env, email);
	return name ? { email, name } : email;
}

/**
 * Render a `from` identity as an RFC 5322 mailbox string for raw headers.
 */
export function formatFromHeader(
	from: string | { email: string; name: string },
): string {
	return typeof from === "string" ? from : `${from.name} <${from.email}>`;
}

/**
 * Raw headers for a stored outbound email/draft that we generated ourselves.
 * Keeps the sender display name attached to the record so later reads (and any
 * UI that replays these headers) show the real From: line.
 */
export function buildOutboundRawHeaders(options: {
	from: string | { email: string; name: string };
	to: string | string[];
	cc?: string | string[];
	bcc?: string | string[];
	subject: string;
	date: string;
	messageId?: string;
	inReplyTo?: string;
	references?: string[];
}): string {
	return JSON.stringify([
		{ key: "from", value: formatFromHeader(options.from) },
		{
			key: "to",
			value: Array.isArray(options.to) ? options.to.join(", ") : options.to,
		},
		...(options.cc ? [{ key: "cc", value: Array.isArray(options.cc) ? options.cc.join(", ") : options.cc }] : []),
		...(options.bcc ? [{ key: "bcc", value: Array.isArray(options.bcc) ? options.bcc.join(", ") : options.bcc }] : []),
		{ key: "subject", value: options.subject },
		{ key: "date", value: options.date },
		...(options.messageId
			? [{ key: "message-id", value: `<${options.messageId}>` }]
			: []),
		...(options.inReplyTo
			? [{ key: "in-reply-to", value: `<${options.inReplyTo}>` }]
			: []),
		...(options.references?.length
			? [{ key: "references", value: options.references.map((r) => `<${r}>`).join(" ") }]
			: []),
	]);
}

// ── Sender Validation ──────────────────────────────────────────────

/**
 * Normalise to/from addresses and validate the sender matches the mailbox.
 * Returns the normalised values or throws with a user-facing message.
 */
export function validateSender(
	to: string | string[],
	from: string | { email: string; name: string },
	mailboxId: string,
): { toStr: string; fromEmail: string; fromDomain: string } {
	const toStr = (Array.isArray(to) ? to.join(", ") : to).toLowerCase();
	const fromEmail = (typeof from === "string" ? from : from.email).toLowerCase();

	if (fromEmail !== mailboxId.toLowerCase()) {
		throw new SenderValidationError("From address must match the mailbox email address");
	}

	const fromDomain = fromEmail.split("@")[1];
	if (!fromDomain) {
		throw new SenderValidationError("Invalid sender email address");
	}

	return { toStr, fromEmail, fromDomain };
}

export class SenderValidationError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "SenderValidationError";
	}
}

// ── Threading ──────────────────────────────────────────────────────

/**
 * Build the References chain and In-Reply-To from an original email.
 */
type ThreadHeaders = Pick<EmailFull, "id" | "message_id" | "email_references" | "thread_id" | "folder_id" | "in_reply_to">;

export function buildReferencesChain(original: ThreadHeaders): {
	originalMsgId: string;
	references: string[];
	threadId: string;
} {
	const originalMsgId = original.message_id || original.id;
	let existingRefs: string[] = [];
	if (original.email_references) {
		try {
			const parsed: unknown = JSON.parse(original.email_references);
			if (Array.isArray(parsed)) existingRefs = parsed.filter((ref) => typeof ref === "string");
		} catch {
			// Malformed JSON in email_references — treat as empty
		}
	}
	const references = [...existingRefs, originalMsgId].filter(Boolean);
	const threadId = original.thread_id || original.id;
	return { originalMsgId, references, threadId };
}

/**
 * Build threading headers (In-Reply-To + References) for the email binding.
 */
export function buildThreadingHeaders(
	originalMsgId: string,
	references: string[],
): Record<string, string> {
	return {
		"In-Reply-To": `<${originalMsgId}>`,
		...(references.length > 0
			? { References: references.map((r) => `<${r}>`).join(" ") }
			: {}),
	};
}

// ── Draft-follows-in_reply_to ──────────────────────────────────────

/**
 * If the given email is a draft with an in_reply_to, resolve the real original.
 * Used by reply/forward routes to avoid threading against the draft itself.
 */
export async function resolveOriginalEmail(
	stub: DurableObjectStub<MailboxDO>,
	email: ThreadHeaders,
): Promise<ThreadHeaders> {
	if (email.folder_id === Folders.DRAFT && email.in_reply_to) {
		const realOriginal = await stub.getEmail(email.in_reply_to);
		if (realOriginal) return realOriginal;
	}
	return email;
}

// ── HTML Utilities ─────────────────────────────────────────────────

/**
 * Convert plain text to a simple HTML block with preserved whitespace.
 * Uses both `white-space:pre-wrap` (modern clients) and `<br>` tags
 * (clients that strip inline styles, e.g. Outlook) as a belt-and-suspenders approach.
 */
export function textToHtml(text: string): string {
	if (!text) return "";
	const escaped = escapeHtml(text).replace(/\n/g, "<br>");
	return `<div style="white-space:pre-wrap">${escaped}</div>`;
}

/**
 * Format a date string for use in quoted reply blocks.
 * @deprecated Use `formatQuotedDate` from `shared/dates` directly.
 */
export const formatEmailDate = formatQuotedDate;

/**
 * Build a quoted reply block HTML string from original email data.
 */
export function buildQuotedReplyBlock(original: {
	date?: string;
	sender?: string;
	body?: string;
}): string {
	if (!original.body) return "";
	
	// HTML-escape sender and date to prevent injection
	const originalSender = escapeHtml(original.sender || "unknown");
	const originalDate = escapeHtml(formatEmailDate(original.date || ""));

	// Sanitize the body to plain text to prevent stored XSS.
	// The original HTML renders safely in the sandboxed iframe, but quoted
	// reply blocks are injected into the compose editor and outgoing emails
	// where raw HTML would execute. Convert to escaped plain text instead.
	const plainBody = stripHtmlToText(original.body);
	const bodyToQuote = escapeHtml(plainBody).replace(/\n/g, "<br>");

	return `<br><blockquote style="border-left: 2px solid #ccc; margin: 0; padding-left: 1em; color: #666;">On ${originalDate}, ${originalSender} wrote:<br><br>${bodyToQuote}</blockquote>`;
}

// ── Tool Logic (getFullEmail / getFullThread) ──────────────────────

type MailboxThreadReaderStub = {
	getThreadEmails: (threadId: string) => Promise<EmailFull[]>;
};

/**
 * Fetch a single email and return it with both HTML and plain-text body.
 * Returns null if the email is not found.
 */
export async function getFullEmail(
	stub: DurableObjectStub<MailboxDO>,
	emailId: string,
) {
	const email = (await stub.getEmail(emailId)) as EmailFull | null;
	if (!email) return null;

	const textBody = email.body ? stripHtmlToText(email.body) : "";
	return { ...email, body_text: textBody, body_html: email.body };
}

/**
 * Fetch all emails in a thread with full bodies in a single DO call.
 * Uses `getThreadEmails` which runs 2 SQL queries (emails + attachments)
 * instead of the previous N+1 pattern (1 list query + N getEmail calls).
 */
export async function getFullThread(
	stub: DurableObjectStub<MailboxDO>,
	threadId: string,
) {
	const threadStub = stub as unknown as MailboxThreadReaderStub;
	const emails = await threadStub.getThreadEmails(threadId);

	const enriched = emails.map((email) => {
		const textBody = email.body ? stripHtmlToText(email.body) : "";
		return { ...email, body_text: textBody };
	});

	// Already sorted ASC by the DO query, but ensure consistency
	enriched.sort(
		(a, b) => new Date(a.date).getTime() - new Date(b.date).getTime(),
	);

	return { thread_id: threadId, message_count: enriched.length, messages: enriched };
}
