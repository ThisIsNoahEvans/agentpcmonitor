# Fleet provider token records

Fleet token analytics reads Antigravity ACP and CLI conversation transcripts,
OpenCode's `opencode.db`, and Cursor Agent SDK `index.db` stores on each
machine. SQLite databases are opened read-only. Account paths come from local
provider configuration. The Antigravity CLI path can be set with
`ANTIGRAVITY_CLI_HOME`.

Antigravity events use conversation and step IDs, OpenCode events use session
and message IDs, and Cursor events use agent and run IDs. Mirrored stores reuse
these identifiers. Model names come from the event metadata when present.
Antigravity transcripts missing a step index are skipped because they cannot
be reliably deduplicated.

A missing required or unreadable store is marked incomplete. Denied accounts
produce no records, and a store shared with a denied account is excluded. An
absent default Antigravity CLI store is optional when an ACP store is configured.
A conversation summary database enriches workspace attribution. If it cannot
be read, transcript tokens can still be counted and coverage is incomplete.

The analytics collector must pass all configured accounts to `scanSessions`
so it can detect denied aliases. Callers that already filter denied accounts
are covered by the local provider settings lookup. After project attribution and account
assembly, it must pass the full extension to `fitAnalyticsPayload`. The
256 KiB budget includes UTF-8 bytes for coverage and account metadata. When
the budget is exceeded, the payload retains a prefix of the newest-first
records and marks coverage as truncated.
