const switchablePattern =
  /service unavailable|provider unavailable|temporarily unavailable|overloaded|over capacity|capacity exceeded|insufficient quota|quota (?:exhausted|exceeded|reached|limit)|exceeded (?:your )?quota|usage limit|billing (?:limit|hard limit)|credit balance|rate[ _-]?limit|\b(?:402|429|502|503|504)\b|服务不可用|配额(?:耗尽|不足|已达上限)|额度耗尽|限流|过载/i;

// Only provider availability/quota failures may switch to the backup Agent.
// Business failures (missing artifacts, invalid results, permissions, timeouts
// without an explicit availability signal) keep their normal handling.
export function switchableProviderFailure(error: unknown) {
  const text = error instanceof Error ? error.message : String(error);
  if (error instanceof Error && /TurnUnavailableError/i.test(error.name)) return undefined;
  // A lost receipt or unverifiable original turn is an unknown outcome, not an
  // explicit provider failure. Reconcile it before considering any switch.
  if (
    /Check the original Agent|Could not verify (?:the turn history|admission|the previous turn|whether)|turn is no longer available/i.test(
      text,
    )
  )
    return undefined;
  if (!switchablePattern.test(text)) return undefined;
  // Missing required outputs / invalid results are business failures even if the
  // preceding provider message mentioned an outage.
  if (
    /did not publish its required workflow artifacts|Invalid workflow result|WorkflowRejected|No workflow result is expected|another active turn/i.test(
      text,
    )
  )
    return undefined;
  return text.slice(0, 1000);
}
