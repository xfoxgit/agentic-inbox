// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

// Drafts group by the message being answered. Other folders use the durable
// thread ID shared with message details and mark-read operations.
const folderConversations = `WITH folder_conversations AS (
    SELECT id, folder_id, CASE
        WHEN folder_id = ?2 THEN COALESCE(in_reply_to, id)
        ELSE thread_id
    END AS conversation_id
    FROM emails
    WHERE folder_id = (SELECT id FROM folders WHERE name = ?1 OR id = ?1 LIMIT 1)
)`;

export const COUNT_CONVERSATIONS = `${folderConversations}
    SELECT COUNT(DISTINCT conversation_id) AS total FROM folder_conversations`;

export const LIST_CONVERSATIONS = `${folderConversations},
    members AS (
        SELECT e.id, e.sender, e.date, e.read, e.folder_id, fc.conversation_id, 1 AS in_folder
        FROM folder_conversations fc JOIN emails e ON e.id = fc.id
        UNION ALL
        SELECT e.id, e.sender, e.date, e.read, e.folder_id, e.thread_id, 0
        FROM emails e
        WHERE e.folder_id != (SELECT folder_id FROM folder_conversations LIMIT 1)
          AND e.thread_id IN (
              SELECT conversation_id FROM folder_conversations WHERE folder_id != ?2
          )
    ), ranked AS (
        SELECT *,
            ROW_NUMBER() OVER (PARTITION BY conversation_id ORDER BY date DESC, id DESC) AS latest,
            ROW_NUMBER() OVER (PARTITION BY conversation_id ORDER BY in_folder DESC, date DESC, id DESC) AS representative
        FROM members
    ), summary AS (
        SELECT conversation_id, COUNT(*) AS thread_count, SUM(read = 0) AS thread_unread_count,
            GROUP_CONCAT(DISTINCT sender) AS participants,
            MAX(folder_id = ?2) AND MAX(CASE WHEN in_folder = 1 THEN folder_id END) != ?2 AS has_draft,
            MAX(read = 1) AND MAX(CASE WHEN latest = 1 THEN folder_id END) NOT IN (?2, ?3) AS needs_reply,
            MAX(CASE WHEN representative = 1 THEN id END) AS representative_id
        FROM ranked GROUP BY conversation_id
    )
    SELECT e.id, e.subject, e.sender, e.recipient, e.date, e.read, e.starred, e.thread_id, e.folder_id,
        e.in_reply_to, e.email_references, SUBSTR(e.body, 1, 300) AS snippet,
        s.thread_count, s.thread_unread_count, s.participants, s.needs_reply, s.has_draft
    FROM summary s JOIN emails e ON e.id = s.representative_id
    ORDER BY e.date DESC, e.id DESC LIMIT ?4 OFFSET ?5`;

// json_each keeps long References headers within the SQLite parameter limit.
export const FIND_REFERENCED_THREAD = `SELECT COALESCE(e.thread_id, e.id) AS thread_id
			 FROM json_each(?1) ref JOIN emails e ON e.message_id = ref.value
			 ORDER BY ref.key, e.date DESC, e.id DESC LIMIT 1`;
