import type { SpaRoutePayload } from './types';

/**
 * How a same-document URL change is recorded. Chrome marks Back and Forward
 * with the forward_back qualifier, both for history entries the page pushed
 * and for fragment changes, so either becomes a `popstate`.
 */
export function sameDocumentMethod(
  kind: 'history' | 'fragment',
  qualifiers: readonly string[] | undefined,
): SpaRoutePayload['method'] {
  if (qualifiers?.includes('forward_back')) return 'popstate';
  return kind === 'history' ? 'pushState' : 'replaceState';
}
