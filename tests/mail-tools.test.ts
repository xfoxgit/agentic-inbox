import assert from "node:assert/strict";
import { test } from "node:test";
import "./helpers/resolve-typescript.mjs";

const { toolDiscardDraft, toolMarkEmailRead, toolSendReply, toolSendEmail, toolUpdateDraft } =
	await import("../workers/lib/tools.ts");
const { isPromptInjection } = await import("../workers/lib/ai.ts");

const mailbox = "support@example.com";
const recipient = "reader@example.org";
function env(stub, extra = {}) {
	return {
		MAILBOX: { idFromName: (id) => id, get: () => stub },
		BUCKET: { get: async () => null },
		...extra,
	};
}

test("a metadata-only draft edit retains the ID and does not replace the body", async () => {
	const updated = [];
	const result = await toolUpdateDraft(env({
		updateDraft: async (id, fields) => { updated.push([id, fields]); return true; },
	}), mailbox, { draftId: "draft", subject: "Revised" });

	assert.equal(result.newDraftId, "draft");
	assert.deepEqual(updated, [["draft", { subject: "Revised", recipient: undefined, body: undefined }]]);
});

test("a draft-only mutation cannot report success for an inbox message", async () => {
	const environment = env({
		updateDraft: async () => false,
		deleteEmail: async (id, folder) => { assert.equal(folder, "draft"); return null; },
	});
	assert.equal((await toolUpdateDraft(environment, mailbox, { draftId: "inbox-message", bodyHtml: "" })).error, "Draft not found");
	assert.equal((await toolDiscardDraft(environment, mailbox, "inbox-message")).error, "Draft not found");
});

test("marking an absent email read reports failure", async () => {
	const result = await toolMarkEmailRead(env({ updateEmail: async () => null }), mailbox, "missing", true);
	assert.equal(result.error, "Email not found");
});

for (const sendReply of [false, true]) {
	test(`MCP ${sendReply ? "reply" : "send"} records the delivery binding's actual Message-ID`, async () => {
		const saved = [];
		const environment = env({
			getEmail: async () => ({ id: "original", message_id: "source@example.org", thread_id: "thread" }),
			checkSendRateLimit: async () => null,
			createEmail: async (folder, record) => saved.push(record),
		}, { EMAIL: { send: async () => ({ messageId: "<delivered@example.net>" }) } });
		const params = { to: recipient, bodyHtml: "Hello", subject: "Hi", originalEmailId: "original" };
		const result = await (sendReply ? toolSendReply : toolSendEmail)(environment, mailbox, params);
		assert.equal(result.status, "sent");
		assert.equal(saved[0].id, result.messageId);
		assert.equal(saved[0].message_id, "delivered@example.net");
		assert.equal(JSON.parse(saved[0].raw_headers).find((h) => h.key === "message-id").value, "<delivered@example.net>");
	});
}

test("only an explicit negative verdict clears incoming email screening", async () => {
	for (const [response, blocked] of [[" NO ", false], ["YES", true], ["", true], ["unknown", true]]) {
		assert.equal(await isPromptInjection({ run: async () => ({ response }) }, "A mail body long enough for screening."), blocked);
	}
});

test("an accepted send reports success with a warning when Sent storage fails", async () => {
	let delivered = 0;
	const environment = env({
		checkSendRateLimit: async () => null,
		createEmail: async () => { throw new Error("storage offline"); },
	}, { EMAIL: { send: async () => { delivered++; return { messageId: "accepted@example.net" }; } } });
	const result = await toolSendEmail(environment, mailbox, { to: recipient, subject: "Hi", bodyHtml: "Hi" });
	assert.equal(delivered, 1);
	assert.equal(result.status, "sent");
	assert.match(result.warning, /could not be saved/);
});
