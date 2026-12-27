import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

describe('the mutation table', () => {
  it("is the server's, copied (npm run mutations)", () => {
    const server = path.resolve(import.meta.dirname, '../../../services/managed-agents/src/actors/org/mutations/table.ts');
    expect(readFileSync(path.resolve(import.meta.dirname, 'mutation-table.ts'), 'utf8')).toBe(readFileSync(server, 'utf8'));
  });
});
