import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import "./helpers/resolve-typescript.mjs";

registerHooks({
	resolve(specifier, context, nextResolve) {
		if (specifier === "agents") return { url: "data:text/javascript,export const getAgentByName = async () => ({fetch:async()=>new Response()})", shortCircuit: true };
		return nextResolve(specifier, context);
	},
});
const { app, receiveEmail } = await import("../workers/index.ts");
const from = "mail@example.com";
const message = { from, to: "reader@example.com", subject: "Subject", text: "Hello" };
const parent = { id: "original", folder_id: "inbox", message_id: "parent@example.org", thread_id: "local-thread" };

function mailbox(stub = {}, send = async () => ({ messageId: "<delivered@example.org>" })) {
	const saved = [], uploads = [], removed = [], marked = [];
	const env = {
		BUCKET: {
			head: async () => ({}), put: async (key) => uploads.push(key),
			delete: async (keys) => removed.push(...keys),
		},
		EMAIL: { send },
		MAILBOX: { idFromName: (id) => id, get: () => ({
			getEmail: async () => parent, createEmail: async (...args) => saved.push(args),
			checkSendRateLimit: async () => null, markThreadRead: async (id) => marked.push(id),
			...stub,
		}) },
	};
	const request = (path, data = message, method = "POST") => app.request(
		"/api/v1/mailboxes/" + from + "/" + path, {
			method, headers: { "Content-Type": "application/json" },
			...(method === "DELETE" ? {} : { body: JSON.stringify(data) }),
		}, env);
	return { request, saved, uploads, removed, marked, env };
}

for (const path of ["emails", "emails/original/reply", "emails/original/forward"]) {
	test(path + " returns a provider failure and cleans staged attachments", async () => {
		const box = mailbox({}, async () => { throw new Error("provider rejected test mail"); });
		const response = await box.request(path, { ...message, attachments: [{
			content: "aGk=", filename: "hello.txt", type: "text/plain", disposition: "attachment",
		}] });
		assert.equal(response.status, 502);
		assert.equal(box.saved.length, 0);
		assert.equal(box.marked.length, 0);
		assert.equal(box.uploads.length, 1);
		assert.deepEqual(box.removed, box.uploads);
	});
	test(path + " archives the accepted Message-ID", async () => {
		const box = mailbox();
		const response = await box.request(path);
		assert.equal(response.status, 202);
		const [folder, row] = box.saved[0];
		assert.equal(folder, "sent");
		assert.equal(row.message_id, "delivered@example.org");
		assert.equal(JSON.parse(row.raw_headers).find(h => h.key === "message-id").value, "<delivered@example.org>");
		assert.equal(row.thread_id, path.endsWith("reply") ? parent.thread_id : row.id);
		assert.equal(row.in_reply_to, path.endsWith("reply") ? parent.message_id : null);
		assert.deepEqual(box.marked, path.endsWith("reply") ? [parent.thread_id] : []);
	});
}

test("an archive failure after acceptance reports sent with a warning", async () => {
	let deliveries = 0;
	const box = mailbox({ createEmail: async () => { throw new Error("test archive failure"); } },
		async () => { deliveries++; return { messageId: "accepted" }; });
	const response = await box.request("emails");
	const result = await response.json();
	assert.equal(response.status, 202);
	assert.equal(deliveries, 1);
	assert.equal(result.status, "sent");
	assert.ok(result.warning);
});

test("editing or discarding a stale draft cannot delete another message", async () => {
	const calls = [];
	const box = mailbox({
		updateDraft: async (id) => { calls.push(["update", id]); return false; },
		deleteEmail: async (id, folder) => { calls.push(["delete", id, folder]); return null; },
	});
	assert.equal((await box.request("drafts", { draft_id: "moved", body: "updated" })).status, 404);
	assert.equal((await box.request("drafts/moved", null, "DELETE")).status, 404);
	assert.deepEqual(calls, [["update", "moved"], ["delete", "moved", "draft"]]);
	assert.equal(box.saved.length, 0);
});

test("inbound replies resolve the nearest stored Message-ID to its local thread", async () => {
	const lookups = [];
	const box = mailbox({
		findThreadByMessageIds: async (ids) => { lookups.push(ids); return "local-thread"; },
	});
	const mail = [
		"From: reader@example.net", "To: " + from, "Subject: Re: Subject",
		"Message-ID: <incoming@example.net>", "In-Reply-To: <parent@example.net>",
		"References: <root@example.net> <parent@example.net>", "", "Thanks!",
	].join("\r\n");
	const bytes = new TextEncoder().encode(mail);
	const background = [];
	await receiveEmail({ to: from, raw: new Blob([bytes]).stream(), rawSize: bytes.length },
		box.env, { waitUntil: (promise) => background.push(promise) });
	await Promise.all(background);
	assert.equal(lookups[0][0], "parent@example.net");
	assert.ok(lookups[0].includes("root@example.net"));
	assert.equal(box.saved[0][1].thread_id, "local-thread");
	assert.equal(box.saved[0][1].message_id, "incoming@example.net");
});
