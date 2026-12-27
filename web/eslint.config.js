import js from '@eslint/js'
import globals from 'globals'
import tseslint from 'typescript-eslint'
import reactHooks from 'eslint-plugin-react-hooks'
import reactRefresh from 'eslint-plugin-react-refresh'
import jsxA11y from 'eslint-plugin-jsx-a11y'
import prettier from 'eslint-config-prettier'
import designSystem from './eslint-design-system.js'
import betterTailwindcss from 'eslint-plugin-better-tailwindcss'
import { getDefaultSelectors } from 'eslint-plugin-better-tailwindcss/defaults'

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
    // src/components/form.tsx for a labelled field. The rules of our own are in
    // eslint-design-system.js.
    files: ['src/**/*.{ts,tsx}'],
    ignores: [
      'src/components/ui/**',
      'src/components/form.tsx',
      'src/**/*.test.{ts,tsx}',
    ],
    plugins: {
      'design-system': designSystem,
      'better-tailwindcss': betterTailwindcss,
    },
    settings: { 'better-tailwindcss': { entryPoint: 'src/index.css' } },
    rules: {
      // The shared fields are controls too: a label wrapped around one is associated with it.
      'jsx-a11y/label-has-associated-control': [
        'error',
        {
          controlComponents: [
            'Input',
            'Textarea',
            'NativeSelect',
            'RadioGroupItem',
          ],
        },
      ],
      'design-system/button-look': 'error',
      // One-off values, from eslint-plugin-better-tailwindcss, which reads the classes wherever
      // they are written (className, cn, cva) and knows the theme in src/index.css.
      'better-tailwindcss/no-restricted-classes': [
        'error',
        {
          // Classes are kept in constants too (FLOAT, TONE_CLASS).
          selectors: [
            ...getDefaultSelectors(),
            {
              kind: 'variable',
              name: '^[A-Z][A-Z_0-9]*$',
              match: [{ type: 'strings' }, { type: 'objectValues' }],
            },
          ],
          restrict: [
            {
              pattern:
                '^(.*:)?[a-z-]+-(red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose|slate|gray|zinc|neutral|stone)-\\d{2,3}(/.+)?$',
              message:
                "Tailwind's own palette is not here: use a colour with a meaning (status-running, status-pending, status-error, primary, muted-foreground), which has its dark value too.",
            },
            {
              pattern: '^(.*:)?shadow(-(2xs|xs|sm|md|lg|xl|2xl))?$',
              message:
                "Tailwind's own shadows are not here: use shadow-control, shadow-raised, shadow-float, shadow-overlay or shadow-modal (src/index.css).",
            },
            {
              pattern: '^(.*:)?text-\\[\\d[\\d.]*(px|rem)\\]$',
              message:
                'A one-off size: use a step of the scale (text-3xs, text-2xs, text-xs, text-meta, text-sm), or add the step in src/index.css if one is missing.',
            },
            {
              pattern: '^(.*:)?rounded(-[a-z]+)?-\\[\\d[\\d.]*(px|rem|em)\\]$',
              message:
                'A one-off radius: use rounded-sm, rounded-md or another step, or add the step in src/index.css.',
            },
            {
              pattern: '^(.*:)?[a-z-]+-\\[#[0-9a-fA-F]{3,8}\\]$',
              message: 'A one-off colour: use a colour from src/index.css.',
            },
            {
              pattern: '^(.*:)?animate-spin$',
              message:
                'Use Spinner (src/components/ui/spinner.tsx), or Loading (src/components/loading.tsx) where content is on its way.',
            },
            {
              pattern: '^(.*:)?z-(\\[.+\\]|[2-9]\\d|\\d{3,})$',
              message:
                'A layer of its own: use z-chrome, z-sidebar or z-overlay (src/index.css) across the app, or z-1 to z-10 inside one part.',
            },
          ],
        },
      ],
      // A class that is misspelt or not ours does nothing, silently; the ignored ones are
      // plain CSS classes of src/index.css.
      'better-tailwindcss/no-unknown-classes': [
        'error',
        {
          ignore: [
            'surface',
            'inspect',
            'dark',
            'caret-end',
            '^oc-.*',
            '^group(/.+)?$',
            '^peer(/.+)?$',
          ],
        },
      ],
      'better-tailwindcss/no-conflicting-classes': 'error',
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
            'Use the field from src/components/ui (Input, Textarea, NativeSelect, RadioGroup, Checkbox, Switch; `bare` on Input, Textarea and NativeSelect when what holds it draws the box) so it looks and focuses as the others do.',
        },
        {
          selector:
            "JSXAttribute[name.name='role'][value.value=/^menu(item.*)?$/]",
          message:
            'Use DropdownMenu (src/components/ui/dropdown-menu.tsx), which places, focuses and closes a menu as the others do; one that opens at a point, not a button, puts its trigger there (RowMenu in src/surface/ui/List.tsx).',
        },
        {
          // A hand-made placeholder: a muted block that pulses.
          selector:
            'Literal[value=/(?=.*\\banimate-pulse\\b)(?=.*\\bbg-muted\\b)/]',
          message:
            'Use Skeleton (src/components/ui/skeleton.tsx) for a placeholder whose shape is known, or LoadingPage (src/components/loading.tsx) for a page on its way.',
        },
      ],
    },
  },
  {
    // A screen copies through useCopy, which says "Copied" only once the clipboard has it and
    // tells of a failure, the same on every screen.
    files: ['src/**/*.tsx'],
    ignores: ['src/**/*.test.tsx'],
    rules: {
      'no-restricted-properties': [
        'error',
        {
          object: 'navigator',
          property: 'clipboard',
          message:
            'Use useCopy (src/lib/use-copy.ts), or CopyRow, CopyCommand or CopyOver (src/components/copy-row.tsx) for a value with its Copy button.',
        },
      ],
    },
  },
  prettier,
)
