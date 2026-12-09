// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

export interface DraftChanges {
	subject?: string;
	recipient?: string;
	body?: string;
	cc?: string | null;
	bcc?: string | null;
	in_reply_to?: string | null;
	thread_id?: string | null;
}

/** Keep the saved header preview consistent with partial draft edits. */
export function updateDraftHeaders(raw: string | null, changes: DraftChanges): string | null {
	if (!raw) return raw;
	let headers: { key: string; value: string }[];
	try {
		headers = JSON.parse(raw);
	} catch {
		return raw;
	}
	if (!Array.isArray(headers) || !headers.every((h) => h && typeof h.key === "string")) return raw;

	const values = {
		to: changes.recipient,
		subject: changes.subject,
		cc: changes.cc,
		bcc: changes.bcc,
		"in-reply-to": changes.in_reply_to ? `<${changes.in_reply_to}>` : changes.in_reply_to,
	};
	for (const [key, value] of Object.entries(values)) {
		if (value === undefined) continue;
		const header = headers.find((h) => h.key.toLowerCase() === key);
		if (value === null) {
			headers = headers.filter((h) => h.key.toLowerCase() !== key);
		} else if (header) {
			header.value = value;
		} else {
			headers.push({ key, value });
		}
	}
	return JSON.stringify(headers);
}
