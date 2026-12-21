# Agent auto-retry

Select **Auto-retry off** above the message box to enable it for that conversation, even during a turn. Select **Auto-retry on** to turn it off. Paseo saves the switch with the agent. Other agents start with it off.

After a temporary network or provider failure, the plugin waits 3, 6, 10, 15 and 20 seconds before successive attempts. It checks the latest turn, queue and agent state. Each retry sends a numbered follow-up asking the same agent to check its progress before continuing. Network interruptions keep retrying every 20 seconds after that. For temporary provider failures the plugin stops after five retries. A new user turn gets a fresh budget. Each attempt uses another model turn and may incur charges. The plugin does not resend the original request. Review the results of any interrupted external actions.

A manual stop, a pending approval, a queued message or a newer turn prevents the retry. The plugin skips background agents and workflow workers. It cannot retry while the daemon is offline.
