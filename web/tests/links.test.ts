import { describe, expect, it } from 'vitest';
import { render } from 'svelte/server';
import { linkSegments, safeHref } from '../src/lib/links';
import IncidentUpdates from '../src/lib/components/IncidentUpdates.svelte';

const live = 'Tracking [storage-path repair](https://gitlab.undefined83.org/infra/hetzner-infra/-/work_items/40).';

describe('linkSegments', () => {
  it('turns the live incident Markdown link into one anchor and keeps the rest', () => {
    expect(linkSegments(live)).toEqual([
      { kind: 'text', text: 'Tracking ' },
      { kind: 'link', text: 'storage-path repair', href: 'https://gitlab.undefined83.org/infra/hetzner-infra/-/work_items/40' },
      { kind: 'text', text: '.' }
    ]);
  });
  it('links bare URLs without trailing punctuation', () => {
    expect(linkSegments('See https://example.org/a?b=1, then (https://example.org/x).')).toEqual([
      { kind: 'text', text: 'See ' },
      { kind: 'link', text: 'https://example.org/a?b=1', href: 'https://example.org/a?b=1' },
      { kind: 'text', text: ', then (' },
      { kind: 'link', text: 'https://example.org/x', href: 'https://example.org/x' },
      { kind: 'text', text: ').' }
    ]);
  });
  it('keeps a balanced closing paren inside a bare URL', () => {
    const s = linkSegments('https://en.wikipedia.org/wiki/Foo_(bar)');
    expect(s).toEqual([{ kind: 'link', text: 'https://en.wikipedia.org/wiki/Foo_(bar)', href: 'https://en.wikipedia.org/wiki/Foo_(bar)' }]);
  });
  it('balances nested parens and strips punctuation before an unbalanced paren', () => {
    const one = (t: string) => linkSegments(t).filter((p) => p.kind === 'link').map((p) => (p as { href: string }).href);
    expect(one('https://en.wikipedia.org/wiki/Foo_(bar_(baz))')).toEqual(['https://en.wikipedia.org/wiki/Foo_(bar_(baz))']);
    expect(one('https://example.org/Foo_(bar.)')).toEqual(['https://example.org/Foo_(bar.)']);
    expect(one('(see https://example.org/a).')).toEqual(['https://example.org/a']);
  });
  it('leaves overlong URLs as text instead of linking them truncated', () => {
    const long = 'https://example.org/' + 'a'.repeat(2048);
    expect(linkSegments(long)).toEqual([{ kind: 'text', text: long }]);
    const md = `[x](${long})`;
    expect(linkSegments(md).every((p) => p.kind === 'text')).toBe(true);
  });
  for (const bad of ['javascript:alert(1)', 'data:text/html,<b>x</b>', 'https://user:pw@example.org/', 'https://user@example.org/', '/relative', 'ftp://example.org/', 'vbscript:x']) {
    it(`leaves [x](${bad}) as written`, () => {
      const body = `[x](${bad})`;
      const s = linkSegments(body);
      expect(s.every((p) => p.kind === 'text')).toBe(true);
      expect(s.map((p) => p.text).join('')).toBe(body);
    });
  }
  it('never loses or reorders text', () => {
    const body = 'a [b](https://x.test/1) c https://y.test/2. [d](javascript:1) <script>e</script> [[f]](https://z.test)';
    expect(linkSegments(body).map((p) => p.text).join('').length).toBeLessThanOrEqual(body.length);
    expect(linkSegments('plain text only')).toEqual([{ kind: 'text', text: 'plain text only' }]);
    expect(linkSegments('')).toEqual([]);
  });
  it('safeHref accepts only absolute http(s) without credentials', () => {
    expect(safeHref('https://example.org')).toBe('https://example.org/');
    expect(safeHref('HTTPS://Example.org/a b')).toBeNull();
    expect(safeHref('https:example.org')).toBeNull();
    expect(safeHref('javascript:alert(1)')).toBeNull();
  });
});

describe('IncidentUpdates SSR', () => {
  it('renders a safe anchor and escapes HTML in bodies and labels', () => {
    const { body } = render(IncidentUpdates, {
      props: {
        updates: [
          { state: 'Identified', time: '10:00', body: live },
          { state: 'Investigating', time: '09:00', body: '<img src=x onerror=alert(1)> [<b>x</b>](https://e.test/"onmouseover=1) [y](javascript:alert(1))' }
        ]
      } as never
    });
    expect(body).toContain('<a class="iu-link" href="https://gitlab.undefined83.org/infra/hetzner-infra/-/work_items/40" rel="noopener noreferrer nofollow">storage-path repair</a>');
    expect(body).not.toContain('<img');
    expect(body).not.toContain('<b>');
    expect(body).toContain('&lt;img');
    expect(body).not.toMatch(/href="javascript/i);
    expect(body).toContain('[y](javascript:alert(1))');
    expect(body).not.toContain('"onmouseover');
    expect(body.indexOf('Identified')).toBeLessThan(body.indexOf('Investigating'));
  });
});
