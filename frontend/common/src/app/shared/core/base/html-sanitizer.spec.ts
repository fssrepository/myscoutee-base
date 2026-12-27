import { sanitizeHtml } from './html-sanitizer';

describe('Shared formatted content', () => {
  it('renders empty optional text and trims the supplied document fragment', () => {
    expect(sanitizeHtml(null)).toBe('');
    expect(sanitizeHtml('  <p>Welcome <strong>back</strong></p>  ')).toBe('<p>Welcome <strong>back</strong></p>');
  });

  it('returns no markup while a browser document is unavailable', () => {
    vi.stubGlobal('document', undefined);
    try { expect(sanitizeHtml('<p>Welcome</p>')).toBe(''); }
    finally { vi.unstubAllGlobals(); }
  });
});
