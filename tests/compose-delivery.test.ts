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

test("only delivery requests can wait beyond the usual API timeout", async (t) => {
	const signals = [];
	t.mock.timers.enable({ apis: ["setTimeout"] });
	t.mock.method(globalThis, "fetch", (_url, options) => new Promise((resolve) => {
		signals.push(options.signal);
		setTimeout(() => resolve(Response.json(sent)), 31_000);
	}));
	const pending = [
		api.sendEmail(mailbox, {}),
		api.replyToEmail(mailbox, "source", {}),
		api.forwardEmail(mailbox, "source", {}),
		api.getEmail(mailbox, "source"),
	];
	t.mock.timers.tick(30_000);
	assert.deepEqual(signals.map((signal) => signal.aborted), [false, false, false, true]);
	t.mock.timers.tick(1000);
	await Promise.all(pending);
});

test("lost delivery confirmations leave the draft in place and warn against resending", async (t) => {
	const requests = [];
	t.mock.method(globalThis, "fetch", async (_url, options) => {
		requests.push(options.method);
		throw new TypeError("connection closed");
	});
	for (const send of [
		() => api.sendEmail(mailbox, {}),
		() => api.replyToEmail(mailbox, "source", {}),
		() => api.forwardEmail(mailbox, "source", {}),
	]) {
		await assert.rejects(
			send().then((result) => finishEmailSend(mailbox, result, "saved-draft")),
			{ message: "Delivery could not be confirmed. Check Sent before sending again." },
		);
	}
	assert.deepEqual(requests, ["POST", "POST", "POST"]);
});

test("a known HTTP error preserves the server's explanation", async (t) => {
	t.mock.method(globalThis, "fetch", async () => Response.json({ error: "Invalid sender" }, { status: 400 }));
	await assert.rejects(api.sendEmail(mailbox, {}), { name: "ApiError", message: "Invalid sender" });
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
