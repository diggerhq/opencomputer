import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

describe('the mutation table', () => {
  it("is the SDK's, copied (npm run mutations)", () => {
    const source = path.resolve(import.meta.dirname, '../../../sdks/typescript/src/computer/mutation-table.ts');
    expect(readFileSync(path.resolve(import.meta.dirname, 'mutation-table.ts'), 'utf8')).toBe(readFileSync(source, 'utf8'));
  });
});
