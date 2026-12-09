import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import "./helpers/resolve-typescript.mjs";

// Exercise the event handler without a Cloudflare account or a live model.
const mocks = new Map([
	["@cloudflare/ai-chat", "export class AIChatAgent {}"],
	["workers-ai-provider", "export const createWorkersAI = ({ binding }) => () => binding.generate;"],
	["ai", `export const generateText = (options) => options.model(options);
		export const streamText = null, convertToModelMessages = null, stepCountIs = null;`],
]);
registerHooks({
	resolve(specifier, context, nextResolve) {
		const source = mocks.get(specifier);
		return source
			? { url: "data:text/javascript," + encodeURIComponent(source), shortCircuit: true }
			: nextResolve(specifier, context);
	},
});
const { EmailAgent } = await import("../workers/agent/index.ts");

function inbox(generate, verdict = "NO") {
	const mailboxId = "support@example.com";
	const email = {
		id: "incoming", sender: "reader@example.org", subject: "Question",
		thread_id: "conversation", body: "What is the status of my request?",
	};
	const records = [];
	const agent = new EmailAgent();
	agent.name = mailboxId;
	agent.messages = [];
	agent.persistMessages = async (messages) => { agent.messages = messages; };
	agent.env = {
		AI: { run: async () => ({ response: verdict }), generate },
		MAILBOX: {
			idFromName: (id) => { assert.equal(id, mailboxId); return id; },
			get: () => ({
				getEmail: async (id) => { assert.equal(id, email.id); return email; },
				getEmails: async () => [],
				createEmail: async (folder, record) => records.push({ folder, ...record }),
			}),
		},
		BUCKET: { get: async () => null },
	};
	return { agent, records, email };
}

test("an inbound event can produce only one reviewed draft for the actual sender", async () => {
	const { agent, records, email } = inbox(async ({ tools }) => {
		assert.deepEqual(Object.keys(tools), ["draft_reply"]);
		assert.equal(tools.draft_reply.execute, undefined);
		const call = { toolName: "draft_reply", input: { body: "Received." } };
		return { staticToolCalls: [call, call], text: "" };
	});
	const result = await agent.handleNewEmail({ emailId: email.id });
	assert.equal(result.status, "draft_generated");
	assert.equal(records.length, 1);
	assert.equal(records[0].folder, "draft");
	assert.equal(records[0].in_reply_to, email.id);
	assert.equal(records[0].recipient, email.sender);
	assert.equal(records[0].thread_id, email.thread_id);
	assert.equal(agent.messages.at(-1).parts[0].text, "Created draft reply to reader@example.org.");
});

test("an indeterminate incoming-mail screening result skips generation", async () => {
	const { agent, records, email } = inbox(() => assert.fail("Generation should be skipped"), "");
	assert.equal((await agent.handleNewEmail({ emailId: email.id })).status, "skipped");
	assert.equal(records.length, 0);
});
