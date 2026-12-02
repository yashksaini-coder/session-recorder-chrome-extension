import { describe, expect, it } from 'vitest';
import { sameDocumentMethod } from './history';

describe('sameDocumentMethod', () => {
  it('records Back and Forward inside one document as popstate', () => {
    expect(sameDocumentMethod('history', ['forward_back'])).toBe('popstate');
    expect(sameDocumentMethod('fragment', ['forward_back'])).toBe('popstate');
  });

  it('records other history and fragment changes as before', () => {
    expect(sameDocumentMethod('history', [])).toBe('pushState');
    expect(sameDocumentMethod('history', undefined)).toBe('pushState');
    expect(sameDocumentMethod('fragment', ['client_redirect'])).toBe('replaceState');
  });
});
