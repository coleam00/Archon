/**
 * A GitHub source binding's `checkout: pr-head`: which bindings may declare it, and the pull
 * request an event starts one on. Apart from the plugin so the configuration schema reads
 * the rules without bundling the plugin.
 */
import {
  type ForgeEvent,
  type ForgeEventSelector,
  type PrRef,
  readForgeEventField,
} from '@archon/forge';

interface PrHeadBinding {
  selector: ForgeEventSelector;
  launch: { isolation: { kind: string } };
  wake?: { checkout?: string };
  checkout?: 'pr-head';
}

/** True when every event `selector` matches is about a pull request. */
function selectsOnlyPullRequests(selector: ForgeEventSelector): boolean {
  if (
    selector.kind === 'pr.lifecycle' ||
    selector.kind === 'review.changed' ||
    selector.kind === 'checks.settled' ||
    selector.subject?.kind === 'pr'
  )
    return true;
  return (selector.predicates ?? []).some(
    predicate =>
      predicate.field === 'subject.kind' &&
      (predicate.equals === 'pr' || (predicate.in?.every(kind => kind === 'pr') ?? false))
  );
}

/** Why a binding's `checkout: pr-head` cannot start on a pull request's head. */
export function prHeadProblems(binding: PrHeadBinding): { path: string[]; message: string }[] {
  if (binding.checkout === undefined) return [];
  const problems: { path: string[]; message: string }[] = [];
  if (!selectsOnlyPullRequests(binding.selector))
    problems.push({
      path: ['selector'],
      message: 'checkout: pr-head needs a selector that matches only pull requests',
    });
  if (binding.wake?.checkout !== undefined)
    problems.push({ path: ['wake', 'checkout'], message: 'a binding takes one checkout' });
  if (binding.launch.isolation.kind !== 'default')
    problems.push({
      path: ['launch', 'isolation'],
      message: "with checkout, isolation must be left out: the engine picks the start's lane",
    });
  return problems;
}

/**
 * The pull request a binding with `checkout` starts on: the one `event` is about, or why
 * there is none. A binding without `checkout` starts on none.
 */
export function prHeadCheckout(
  checkout: PrHeadBinding['checkout'],
  event: ForgeEvent
): { checkoutPr?: PrRef } | { reason: string } {
  if (checkout === undefined) return {};
  const host = readForgeEventField(event, 'repository.host');
  const path = readForgeEventField(event, 'repository.path');
  const number = readForgeEventField(event, 'subject.number');
  if (
    readForgeEventField(event, 'subject.kind') !== 'pr' ||
    typeof host !== 'string' ||
    typeof path !== 'string' ||
    typeof number !== 'number'
  )
    return { reason: 'checkout: pr-head: the event names no pull request' };
  return { checkoutPr: { repo: { host, path }, number } };
}
