# Agent auto-retry

Select **Auto-retry off** above the message box to enable it for that conversation, even during a turn. Select **Auto-retry on** to turn it off. Paseo saves the switch with the agent. Other agents start with it off.

After a temporary network or provider failure, the plugin waits 3, 6, 10, 15 and 20 seconds before successive attempts. It checks the latest turn, queue and agent state. Each retry sends a numbered follow-up asking the same agent to check its progress before continuing. Network interruptions keep retrying every 20 seconds after that. For temporary provider failures the plugin stops after five retries. A new user turn gets a fresh budget. Each attempt uses another model turn and may incur charges. The plugin does not resend the original request. Review the results of any interrupted external actions.

A manual stop, a pending approval, a queued message or a newer turn prevents the retry. The plugin skips background agents and workflow workers. It cannot retry while the daemon is offline.

## R26 · Pending · Retry transient provider and transport errors

When auto-retry is on, route `Error: RetriableError: [resource_exhausted] Error` through the network retry policy. Apply the same classification in conversation and workflow recovery. Inspect the failed provider call’s code, message and nested causes. Keep the original error and record which rule matched. Never classify a turn from user text, model output, tool stderr or unrelated daemon logs.

| Failure                                                                                                                                                                   | Expected handling                                                                                                                                                                                |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `RetriableError` with `[resource_exhausted]`, `[unavailable]` or `[deadline_exceeded]`                                                                                    | Use network backoff. Accept mixed case and an optional outer `Error:`.                                                                                                                           |
| `UND_ERR_SOCKET`, `ERR_STREAM_PREMATURE_CLOSE`, `ERR_HTTP2_GOAWAY_SESSION`, `ERR_CONNECTION_RESET`, `ERR_CONNECTION_CLOSED`, `EHOSTUNREACH`                               | Use network backoff for a failed provider connection. Recognize browser `net::` prefixes.                                                                                                        |
| `Failed to fetch`, `other side closed`, `socket closed unexpectedly`, `temporary failure in name resolution`, `upstream connect error or disconnect/reset before headers` | Treat transport failures like the existing `fetch failed` and `socket hang up` cases.                                                                                                            |
| `ECONNABORTED`, `unexpected EOF`, `error decoding response body`                                                                                                          | Require evidence of a transport interruption such as a socket timeout or truncated response stream. Check for cancellation separately. File errors and malformed responses alone do not qualify. |
| HTTP 429 or 503 without a more specific cause                                                                                                                             | Preserve the existing temporary provider policy and retry budget.                                                                                                                                |

Explicit cancellation, billing or quota exhaustion, authentication, permissions, unsupported regions or models, invalid requests and context limits take precedence over retry hints. A bare `resource_exhausted`, `unknown`, `internal` or `aborted` code alone does not qualify for network retries.

### Acceptance

- Run the same table of synthetic failures through both classifiers, including nested causes, case variants and conflicting permanent errors. In a conversation, simulate six consecutive occurrences of the reported error. Verify the sixth retry is scheduled after 20 seconds and that turning auto-retry off or stopping cancels it.
- In a workflow, the orchestration plugin owns recovery. Apply the same classification to the failed provider call and follow [R17](../../docs/specs/dynamic-workflow-nodes.md#r17-断线后核对结果再重试). A diagnosis failure retries diagnosis only. Verify that a completed worker, an unresolved external action and a pending approval are never replayed.
- Verify that a Git command reporting `unexpected EOF`, a local JSON parse failure, `429 insufficient_quota` and a user stop during a timeout never start another turn.
