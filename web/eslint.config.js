import js from '@eslint/js'
import globals from 'globals'
import tseslint from 'typescript-eslint'
import reactHooks from 'eslint-plugin-react-hooks'
import reactRefresh from 'eslint-plugin-react-refresh'
import jsxA11y from 'eslint-plugin-jsx-a11y'
import prettier from 'eslint-config-prettier'

export default tseslint.config(
  {
    ignores: ['dist'],
  },
  js.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  {
    languageOptions: {
      parserOptions: {
        projectService: {
          allowDefaultProject: ['*.config.ts', 'eslint.config.js'],
        },
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
  {
    // Config files aren't part of the app tsconfig → no type-aware linting.
    files: ['**/*.config.{ts,js}', 'eslint.config.js'],
    extends: [tseslint.configs.disableTypeChecked],
  },
  jsxA11y.flatConfigs.recommended,
  reactRefresh.configs.vite,
  {
    files: ['**/*.{ts,tsx}'],
    languageOptions: {
      ecmaVersion: 2020,
      globals: globals.browser,
    },
    // react-hooks 7 still exposes a legacy string-array `plugins` in its
    // recommended config, so register the plugin here and take its rules.
    plugins: { 'react-hooks': reactHooks },
    rules: { ...reactHooks.configs['recommended-latest'].rules },
  },
  {
    // shadcn-generated primitives: we own them but keep them close to upstream.
    // They co-export variant helpers (e.g. buttonVariants) alongside components.
    files: ['src/components/ui/**'],
    rules: {
      'react-refresh/only-export-components': 'off',
      // InputGroupAddon (upstream shadcn) forwards a click on its padding to the
      // input; keyboard users reach the input itself, so no key handler is needed.
      'jsx-a11y/click-events-have-key-events': 'off',
      'jsx-a11y/no-noninteractive-element-interactions': 'off',
    },
  },
  {
    // One place for how a control looks (work 200): the parts in src/components/ui.
    // What was there before the rule is counted in eslint-suppressions.json, which only shrinks.
    files: ['src/**/*.tsx'],
    ignores: ['src/components/ui/**', 'src/**/*.test.tsx'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: "JSXOpeningElement[name.name='button']",
          message:
            "Use <Button> for an act with a button's look, or <Pressable> for a row, a chip or words that are pressed (src/components/ui).",
        },
        {
          selector: 'JSXOpeningElement[name.name=/^(input|textarea|select)$/]',
          message:
            'Use the field from src/components/ui (Input, Textarea, Checkbox, Switch) so it looks and focuses as the others do.',
        },
        {
          selector:
            "JSXOpeningElement[name.name='Button'] > JSXAttribute[name.name='className'] Literal[value=/(^|\\s)([a-z-]+:)*(bg-|text-(?!left|center|right|start|end)|rounded|h-|min-h-|px-|py-|font-|shadow|border|size-)/]",
          message:
            'A Button gets its look from variant and size, not from classes where it is used: pick one, or add what is missing to src/components/ui/button.tsx. Classes here are for where it sits (margin, width, position, hidden).',
        },
      ],
    },
  },
  prettier,
)
