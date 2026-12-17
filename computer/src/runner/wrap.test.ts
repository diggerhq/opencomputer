import { describe, expect, it } from 'vitest';
import { BLOCK, block, cut, quoted } from './wrap.js';

describe('the wrappers', () => {
  it('wrap text in a block of its kind with a random tag and attributes that cannot end the tag', () => {
    expect(block('data', 'Work: "A".', {}, '0a1b2c3d')).toBe('<data_0a1b2c3d>\nWork: "A".\n</data_0a1b2c3d>');
    expect(block('said', 'Never deploy on a Friday.', { by: 'Sam "the" <boss>\nx', what: 'instructions for this area', from: undefined }, '0a1b2c3d')).toBe(
      '<said_0a1b2c3d by="Sam the boss x" what="instructions for this area">\nNever deploy on a Friday.\n</said_0a1b2c3d>',
    );
    const a = block('data', 'x');
    expect(a).toMatch(/^<data_[0-9a-f]{8}>\nx\n<\/data_[0-9a-f]{8}>$/);
    expect(block('data', 'x')).not.toBe(a);
  });

  it('a block is found again, for text that must be read without it', () => {
    const text = `Before ${block('data', 'inside')} between ${block('said', 'said')} after`;
    expect(text.replace(BLOCK, '').replace(/\s+/g, ' ')).toBe('Before between after');
  });

  it('quotes a name on one line and cuts with a mark', () => {
    expect(quoted('Fix the\n "rounding"  bug')).toBe(`"Fix the 'rounding' bug"`);
    expect(quoted(null)).toBe('""');
    expect(cut('abcdef', 3)).toBe('abc\n[cut]');
    expect(cut('abc', 3)).toBe('abc');
    expect(cut('abcdef', 2, '[cut: narrow with state or limit]')).toBe('ab\n[cut: narrow with state or limit]');
  });
});
