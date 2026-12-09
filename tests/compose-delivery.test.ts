import assert from "node:assert/strict";
import { test } from "node:test";
import api, { finishEmailSend } from "../app/services/api.ts";

const mailbox = "agent@example.org";
const sent = { id: "sent-id", status: "sent" as const };

test("new emails, replies and forwards preserve the server's archival warning", async (t) => {
	const response = { ...sent, warning: "Email accepted. Could not confirm a copy in Sent." };
	const requests = [];
	t.mock.method(globalThis, "fetch", async (url, options) => {
		requests.push([url, options.method]);
		return Response.json(response, { status: 202 });
	});
	const results = [
		await api.sendEmail(mailbox, {}),
		await api.replyToEmail(mailbox, "source", {}),
		await api.forwardEmail(mailbox, "source", {}),
	];
	for (const result of results) {
		assert.equal(await finishEmailSend(mailbox, result, "saved-draft"), response.warning);
	}
	assert.deepEqual(requests, ["", "/source/reply", "/source/forward"].map((path) => [
		`/api/v1/mailboxes/${mailbox}/emails${path}`, "POST",
	]));
});

test("an archived send deletes only the saved draft through the guarded endpoint", async (t) => {
	const requests = [];
	t.mock.method(globalThis, "fetch", async (url, options) => {
		requests.push([url, options.method]);
		return new Response(null, { status: 204 });
	});
	assert.equal(await finishEmailSend(mailbox, sent), "Email sent!");
	assert.equal(await finishEmailSend(mailbox, sent, "saved-draft"), "Email sent!");
	assert.deepEqual(requests, [[`/api/v1/mailboxes/${mailbox}/drafts/saved-draft`, "DELETE"]]);
});

test("a concurrently moved draft cannot turn successful delivery into a send failure", async (t) => {
	t.mock.method(globalThis, "fetch", async () => Response.json({ error: "Draft not found" }, { status: 404 }));
	assert.match(await finishEmailSend(mailbox, sent, "moved-draft"), /^Email sent\. The saved draft could not be removed\./);
});
