import { describe, expect, it } from 'vitest';
import { secretNameProblem } from './secret-names.js';

describe('secretNameProblem', () => {
  it('refuses names that would change how the session runs', () => {
    for (const n of ['PATH', 'HOME', 'SP_RUN', 'CLAUDE_ENV_FILE', 'ANTHROPIC_API_KEY', 'GIT_ASKPASS', 'LD_PRELOAD', 'NODE_OPTIONS', 'BASH_ENV', 'HTTPS_PROXY', 'https_proxy', 'PROMPT_COMMAND', 'PYTHONSTARTUP', 'NODE_EXTRA_CA_CERTS'])
      expect(secretNameProblem(n)).toMatch(/reserved/);
  });
});
