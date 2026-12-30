import { useCallback, useState } from "react";
import { useSubscription } from "@getpaseo/plugin/client";
import { observeRun, type Run } from "../shared/contracts.js";

export function useRunSubscription(
  agentId: string,
  receive: (run: Run | null) => void,
  runId?: string,
) {
  // A fresh subscription asks the server to recheck deferred runs. Keep the
  // mounted form, but never treat the acknowledgement as a fresh snapshot.
  const [contract, setContract] = useState(observeRun);
  const [awaiting, setAwaiting] = useState(false);
  const subscription = useSubscription(
    contract,
    runId ? { agentId, runId } : { agentId },
    ({ run }) => {
      setAwaiting(false);
      receive(run);
    },
  );
  const reconnect = useCallback(() => {
    setAwaiting(true);
    setContract({ ...observeRun });
  }, []);
  const disconnected = subscription.status === "closed" || subscription.status === "error";
  const live = !awaiting && subscription.status === "live";
  const canReconnect = (run?: Run | null) =>
    disconnected || (live && run?.publicationIssue === "unverified");
  return { subscription, disconnected, reconnect, live, canReconnect };
}
