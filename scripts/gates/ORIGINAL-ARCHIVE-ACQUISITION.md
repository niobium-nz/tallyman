# Original archive transport (source-only draft)

The official [Actions artifact REST API](https://docs.github.com/en/rest/actions/artifacts) specifies a short-lived redirect for the ZIP endpoint, and [hosted runner network requirements](https://docs.github.com/en/actions/reference/runners/github-hosted-runners) identify the exact results-receiver hostname and Azure Blob suffix for workflow artifact communication. These are *not* proof of the actual current redirect destination for this endpoint. The source-only adapter strictly accepts an authenticated canonical API 302 to the exact documented receiver or a single canonical Azure storage-account label under that documented suffix, with HTTPS, bounded path/query and no userinfo, port, fragment or other origin. It does not permit a caller-selected destination, guessed tenant, redirect chain, forwarding credentials or using a different credential on denial. The short-lived signed URL is sensitive and never logged or returned.

The draft requires the exact pinned original source, run ID, attempt and numeric canonical repository ID supplied by a future trusted runner. It independently verifies canonical repository, workflow, successful run and attempt, all three exact successful jobs and exactly three named native nonexpired artifacts with consistent list/individual size, SHA-256, exact canonical UTC future expiration and provenance. Branch main means historical original main source, not proof that it remains current HEAD; a separate protected controller must check current trusted source admission and original active release relationship. Only exact ZIP/octet-stream types, absent/identity encoding, and a matching Content-Length if supplied are admitted before any file write. After exact raw bounded credential-free streaming into owner-private exclusive files, repeat native metadata checks and only return paths/metadata for the separate custody verifier. No release archive is reconstructed or claimed from extracted files. All paths/data stay private; no source/log output includes signed URLs or arbitrary service responses. The adapter has no CLI or default transport. The combined source adds a separately gated protected fixed custody runner; no live acquisition invocation has occurred.

Before production use, independently review the native response shapes and actual exact redirect classification under an explicit protected read-only qualification; anything inconsistent, undocumented or denied remains HOLD, never a reason to widen host scope. The Azure suffix is a shared public service namespace, not proof of a particular GitHub tenant; trust is limited to the authenticated canonical GitHub response and native pinned ZIP digest, with no credentials beyond the signed URL sent to that redirect destination. No actual route or raw archive is qualified by these fictional tests. Subsequent custody verification, independent storage admission, epoch gate, owner quiescence/headroom and actual deployment acceptance remain separate.

## Transport qualification before one-shot custody

While controller development is ongoing, the separate fixed protected
`original-archive-qualification` workflow may verify the exact active original
current-main Release's three native archives in an exclusive ephemeral directory,
with explicit Queue pause, idle controls, empty unclaimed epoch rows and repeated
current-main/target readback. It has no private evidence token/pins, no private
store import or operation, no intent/draft/result, no retained artifact output
and no cloud mutation. On success it deletes its temporary bytes and emits only
categorical transport qualification. A failure reports only fixed stage/reason
and no private details. Neither outcome creates durable custody or proves
quiescence/headroom/activation.

Defer the resource-global one-shot durable custody workflow until all required
epoch/phase-controller source is merged, the resulting ordinary Release passed,
its original current source remains exact, and independent prerequisite review
is complete. Reacquire and reverify the final current original archives instead
of using previous qualification bytes, then use the fixed durable custody
procedure once. Do not consume the global immutable slot on an interim
controller revision, since an ordinary later Release would change the original.
