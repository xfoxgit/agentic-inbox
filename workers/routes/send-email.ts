// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

import type { Context } from "hono";
import { sendEmail } from "../email-sender";
import { storeAttachments, deleteStoredAttachments } from "../lib/attachments";
import {
	buildOutboundRawHeaders, buildReferencesChain, buildThreadingHeaders,
	resolveOriginalEmail, SenderValidationError, validateSender,
} from "../lib/email-helpers";
import type { MailboxContext } from "../lib/mailbox";
import { SendEmailRequestSchema } from "../lib/schemas";
import { Folders } from "../../shared/folders";

export async function sendMailboxEmail(c: Context<MailboxContext>, mode: "new" | "reply" | "forward") {
	const parsed = SendEmailRequestSchema.safeParse(await c.req.json());
	if (!parsed.success) return c.json({ error: parsed.error.issues[0].message }, 400);
	const body = parsed.data;
	const { to, cc, bcc, from, subject, html, text, attachments } = body;
	const stub = c.var.mailboxStub;
	let sender;
	try {
		sender = validateSender(to, from, c.req.param("mailboxId")!);
	} catch (error) {
		if (error instanceof SenderValidationError) return c.json({ error: error.message }, 400);
		throw error;
	}

	const id = crypto.randomUUID();
	let inReplyTo = mode === "new" ? body.in_reply_to : undefined;
	let references = mode === "new" ? body.references : undefined;
	let threadId: string = (mode === "new" && (body.thread_id || inReplyTo)) || id;
	if (mode !== "new") {
		const original = await stub.getEmail(c.req.param("id")!);
		if (!original) return c.json({ error: "Original email not found" }, 404);
		if (mode === "reply") {
			const chain = buildReferencesChain(await resolveOriginalEmail(stub, original));
			inReplyTo = chain.originalMsgId;
			references = chain.references;
			threadId = chain.threadId;
		}
	}

	const rateLimit = await stub.checkSendRateLimit();
	if (rateLimit) return c.json({ error: rateLimit }, 429);
	const stored = await storeAttachments(c.env.BUCKET, id, attachments);
	let messageId: string;
	try {
		({ messageId } = await sendEmail(c.env.EMAIL, {
			to, cc, bcc, from, subject, html, text, attachments,
			headers: inReplyTo ? buildThreadingHeaders(inReplyTo, references || []) : undefined,
		}));
	} catch (error) {
		console.error("Email provider failed to confirm delivery", id, error);
		await deleteStoredAttachments(c.env.BUCKET, id, stored).catch((cleanupError) =>
			console.error("Failed to clean up outgoing attachments", id, cleanupError));
		return c.json({ error: "The email provider did not confirm delivery." }, 502);
	}

	const date = new Date().toISOString();
	const addressList = (value?: string | string[]) =>
		(Array.isArray(value) ? value.join(", ") : value)?.toLowerCase() || null;
	try {
		await stub.createEmail(Folders.SENT, {
			id, subject, sender: sender.fromEmail, recipient: sender.toStr,
			cc: addressList(cc), bcc: addressList(bcc), date, body: html || text || "",
			thread_id: threadId, message_id: messageId, in_reply_to: inReplyTo || null,
			email_references: references ? JSON.stringify(references) : null,
			raw_headers: buildOutboundRawHeaders({ from, to, cc, bcc, subject, date, messageId, inReplyTo, references }),
		}, stored);
	} catch (error) {
		console.error("Could not confirm Sent copy after provider acceptance", id, messageId, error);
		return c.json({ id, status: "sent", warning: "Email accepted. Could not confirm that a copy was saved in Sent." }, 202);
	}
	if (mode === "reply") {
		await stub.markThreadRead(threadId).catch((error) => console.error("Could not mark thread read", threadId, error));
	}
	return c.json({ id, status: "sent" }, 202);
}
