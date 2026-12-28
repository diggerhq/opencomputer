// The parts of src/components/ui that the gallery does not show, read from its own files. In a file
// of its own, since a glob leaves out the file it is written in.
const HERE = Object.values(
  import.meta.glob<string>(['./*.tsx', '../components/confirm-dialog.tsx'], {
    query: '?raw',
    import: 'default',
    eager: true,
  }),
).join()

export const MISSING = Object.keys(import.meta.glob('../components/ui/*.tsx'))
  .map((path) => path.replace(/^.*\/|\.tsx$/g, ''))
  .filter((name) => !HERE.includes(`@/components/ui/${name}'`))
