// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { mailboxMigrations } from "../workers/durableObject/migrations.ts";
import {
	COUNT_CONVERSATIONS, LIST_CONVERSATIONS, FIND_REFERENCED_THREAD,
} from "../workers/durableObject/conversations.ts";
import { updateDraftHeaders } from "../workers/durableObject/drafts.ts";
import { deleteStoredAttachments, storeAttachments } from "../workers/lib/attachments.ts";

test("legacy mail uses the same thread in pagination, details and later replies", () => {
	const db = new DatabaseSync(":memory:");
	try {
		const migrationIndex = mailboxMigrations.findIndex((m) => m.name === "9_backfill_legacy_threads");
		for (const migration of mailboxMigrations.slice(0, migrationIndex)) db.exec(migration.sql);
		const insert = db.prepare(`INSERT INTO emails
			(id, folder_id, subject, thread_id, date, read, in_reply_to, message_id)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
		insert.run("a", "inbox", "Hello", null, "2026-01-01", 0, null, "first@example");
		insert.run("b", "inbox", "RE: Hello", null, "2026-01-02", 1, null, "second@example");
		insert.run("blank1", "inbox", "", null, "2026-01-01", 1, null, null);
		insert.run("blank2", "inbox", null, null, "2026-01-01", 0, null, null);
		insert.run("m1", "inbox", "A subject", "existing", "2026-02-01", 1, null, "third@example");
		insert.run("m2", "inbox", "Different subject", "existing", "2026-02-02", 0, null, null);
		insert.run("m3", "sent", "Reply", "existing", "2026-02-03", 1, null, null);
		insert.run("d1", "draft", "A reply draft", "existing", "2026-02-04", 1, "m2", null);
		insert.run("d2", "draft", "A second draft", "existing", "2026-02-05", 1, "m2", null);

		for (const migration of mailboxMigrations.slice(migrationIndex)) db.exec(migration.sql);
		const list = (folder: string) => db.prepare(LIST_CONVERSATIONS).all({
			1: folder, 2: "draft", 3: "sent", 4: 25, 5: 0,
		});
		const inbox = list("inbox");
		assert.equal(inbox.length, 4);
		assert.equal(db.prepare(COUNT_CONVERSATIONS).get({ 1: "inbox", 2: "draft" })?.total, inbox.length);
		const legacy = inbox.find((m) => m.id === "b");
		assert.equal(legacy?.thread_count, 2);
		assert.equal(legacy?.needs_reply, 1);
		assert.deepEqual(
			db.prepare("SELECT id FROM emails WHERE thread_id = ? ORDER BY id").all(String(legacy?.thread_id)).map((m) => m.id),
			["a", "b"],
		);
		const existing = inbox.find((m) => m.id === "m2");
		assert.equal(existing?.thread_count, 5);
		assert.equal(existing?.thread_unread_count, 1);
		assert.equal(existing?.has_draft, 1);
		assert.equal(existing?.needs_reply, 0);
		const drafts = list("Drafts");
		assert.equal(drafts.length, 1);
		assert.equal(drafts[0].id, "d2");
		assert.equal(drafts[0].thread_count, 2);
		assert.equal(db.prepare(COUNT_CONVERSATIONS).get({ 1: "Drafts", 2: "draft" })?.total, 1);
		// A long header uses one binding and the first known reference wins.
		const refs = [...Array.from({ length: 160 }, (_, i) => `missing${i}`), "third@example", "first@example"];
		assert.equal(db.prepare(FIND_REFERENCED_THREAD).get({ 1: JSON.stringify(refs) })?.thread_id, "existing");
		assert.equal(db.prepare(FIND_REFERENCED_THREAD).get({ 1: '["second@example"]' })?.thread_id, "a");
	} finally {
		db.close();
	}
});

test("backfill keeps sent replies and drafts with their legacy parent across folders", () => {
	const db = new DatabaseSync(":memory:");
	try {
		const index = mailboxMigrations.findIndex((m) => m.name === "9_backfill_legacy_threads");
		for (const migration of mailboxMigrations.slice(0, index)) db.exec(migration.sql);
		const insert = db.prepare("INSERT INTO emails (id, folder_id, subject, thread_id) VALUES (?, ?, ?, ?)");
		insert.run("a", "inbox", "Topic", null);
		insert.run("b", "inbox", "Re: Topic", null);
		insert.run("c", "sent", "Reply", "b");
		insert.run("d", "draft", "Follow up", "b");
		// The explicit conversation and its replies share the same subject
		// in Inbox. Its ID also sorts before either legacy message ID.
		insert.run("0", "inbox", "Topic", "0");
		insert.run("e", "sent", "Re: Topic", "0");
		// An explicit message whose row ID is a thread key is not a legacy alias.
		insert.run("f", "archive", "Forward", "c");

		db.exec(mailboxMigrations[index].sql);
		assert.deepEqual(
			db.prepare("SELECT id, thread_id FROM emails ORDER BY id").all().map((r) => [r.id, r.thread_id]),
			[["0", "0"], ["a", "a"], ["b", "a"], ["c", "a"], ["d", "a"], ["e", "0"], ["f", "c"]],
		);
		const inbox = db.prepare(LIST_CONVERSATIONS).all({ 1: "inbox", 2: "draft", 3: "sent", 4: 25, 5: 0 });
		const legacy = inbox.find((email) => email.thread_id === "a");
		assert.equal(legacy?.thread_count, 4);
		assert.equal(legacy?.has_draft, 1);
	} finally {
		db.close();
	}
});

test("draft header edits preserve the original From and Date and support clearing recipients", () => {
	const original = JSON.stringify([
		{ key: "from", value: "A <a@example.com>" },
		{ key: "date", value: "2026-01-02" },
		{ key: "To", value: "old@example.com" },
		{ key: "cc", value: "removed@example.com" },
	]);
	assert.deepEqual(JSON.parse(updateDraftHeaders(original, {
		recipient: "new@example.com", cc: null, subject: "Edited", body: "Hello",
	})!), [
		{ key: "from", value: "A <a@example.com>" },
		{ key: "date", value: "2026-01-02" },
		{ key: "To", value: "new@example.com" },
		{ key: "subject", value: "Edited" },
	]);
	assert.equal(updateDraftHeaders(null, { subject: "Legacy" }), null);
});

test("a failed attachment upload removes the earlier objects from that batch", async () => {
	const stored = new Set<string>();
	const bucket = {
		async put(key: string) { stored.add(key); },
		async delete(keys: string[]) { for (const key of keys) stored.delete(key); },
	} as unknown as R2Bucket;
	const attachment = { filename: "file", type: "text/plain", disposition: "attachment", content: "YQ==" };
	await assert.rejects(() => storeAttachments(bucket, "message", [attachment, { ...attachment, content: "%" }]));
	assert.equal(stored.size, 0);
});

test("attachment cleanup splits large batches at the R2 limit", async () => {
	const batches: string[][] = [];
	const bucket = { async delete(keys: string[]) { batches.push(keys); } } as unknown as R2Bucket;
	const attachments = Array.from({ length: 1001 }, (_, i) => ({ id: String(i), filename: "part" }));
	await deleteStoredAttachments(bucket, "message", attachments);
	assert.deepEqual(batches.map((keys) => keys.length), [1000, 1]);
	assert.equal(batches[1][0], "attachments/message/1000/part");
});
