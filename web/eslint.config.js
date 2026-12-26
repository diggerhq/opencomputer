import js from '@eslint/js'
import globals from 'globals'
import tseslint from 'typescript-eslint'
import reactHooks from 'eslint-plugin-react-hooks'
import reactRefresh from 'eslint-plugin-react-refresh'
import jsxA11y from 'eslint-plugin-jsx-a11y'
import prettier from 'eslint-config-prettier'
import designSystem from './eslint-design-system.js'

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
          allowDefaultProject: [
            '*.config.ts',
            'eslint.config.js',
            'eslint-design-system.js',
            'scripts/*.mjs',
          ],
        },
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
  {
    // Config files aren't part of the app tsconfig → no type-aware linting.
    files: [
      '**/*.config.{ts,js}',
      'eslint.config.js',
      'eslint-design-system.js',
      'scripts/*.mjs',
    ],
    extends: [tseslint.configs.disableTypeChecked],
  },
  {
    // Run by node; the page code in them runs in the browser they drive.
    files: ['scripts/*.mjs'],
    languageOptions: { globals: { ...globals.node, ...globals.browser } },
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
    // One place for how a control looks (work 200): the parts in src/components/ui, and
    // src/components/form.tsx for a labelled field. The rules are in eslint-design-system.js;
    // what was there before them is counted in eslint-suppressions.json, which only shrinks.
    files: ['src/**/*.tsx'],
    ignores: [
      'src/components/ui/**',
      'src/components/form.tsx',
      'src/**/*.test.tsx',
    ],
    plugins: { 'design-system': designSystem },
    rules: {
      // The shared fields are controls too: a label wrapped around one is associated with it.
      'jsx-a11y/label-has-associated-control': [
        'error',
        {
          controlComponents: ['Input', 'Textarea', 'NativeSelect', 'Radio'],
        },
      ],
      'design-system/button-look': 'error',
      'design-system/scale-values': 'error',
      'no-restricted-syntax': [
        'error',
        {
          selector: "JSXOpeningElement[name.name='button']",
          message:
            "Use <Button> for an act with a button's look, or <Pressable> for a row, a chip or words that are pressed (src/components/ui).",
        },
        {
          // A file input or a hidden one has no look to keep.
          selector:
            "JSXOpeningElement[name.name=/^(input|textarea|select)$/]:not(:has(JSXAttribute[name.name='type'][value.value=/^(file|hidden)$/]))",
          message:
            'Use the field from src/components/ui (Input, Textarea, NativeSelect, Radio, Checkbox, Switch; `bare` on Input and Textarea when what holds it draws the box) so it looks and focuses as the others do.',
        },
      ],
    },
  },
  prettier,
)
