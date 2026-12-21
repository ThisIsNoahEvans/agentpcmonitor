# Automatic session attribution

Fleet AI analytics links provider log sessions to T3 threads, tracked issues
and merged pull requests without operator mappings. Linking runs on each
machine against its own T3 state database, opened read-only, and the result is
sent with that machine's analytics extension. The hub combines machines for the
fleet scope and uses only a machine's own links for the machine scope.

## Evidence

- **Thread.** A session links to a T3 thread through the provider thread's
  `nativeThreadRef`, which must be marked `strong` and name the same driver.
  Its `nativeId` equals the session ID in the provider's log or store. Claude,
  Codex, Antigravity, Cursor and OpenCode drivers are matched. A session that
  matches no thread, only a weak reference, or more than one thread stays
  Unknown.
- **Task.** A thread with exactly one distinct linked tracker issue gives the
  task, written as `scope#key` for GitHub, for example `owner/repo#65`. Several
  issues leave the task Unknown. A subagent thread with no issues or pull
  requests of its own inherits from the parent named in its recorded lineage.
- **Merged PR.** T3 stores the last synced PR snapshot on each thread. A PR
  counts only when the snapshot says `merged` with a past `mergedAt` and the
  PR URL is an HTTPS pull request URL whose host, repository and number match
  the recorded fields. When the thread payload and the legacy per-thread table
  both describe a PR, the more recently synced one wins. A thread with exactly
  one such PR gives the reference. Several merged PRs leave it Unknown, and
  open or closed PRs are never credited.
- **Merge time.** Usage after the verified merge time is not credited to that
  PR. The task and thread still apply.

No network request is made, so the evidence is as current as T3's last PR sync.
When a machine disagrees with another about a session's thread, or about its
task or PR, the fleet view leaves that field Unknown.

## Overrides and reporting

`ANALYTICS_ATTRIBUTION` fields override the automatic value one field at a time.
Threads that share a title stay separate, and their rows are labelled with the
start of the thread ID. Each report includes an `attribution` summary with the
events and tokens attributed to a thread, task and PR, the sessions left
unknown because the evidence was ambiguous or absent, and machines whose T3
state could not be read. The `omitted` map counts rows beyond each breakdown's
50-row cap.

Links are limited to 400 recent sessions and 48 KiB per machine, and they are
dropped for records trimmed by the analytics transport budget.
