import type { BotGrant } from '@opencomputer/sdk/computer'
import { Select } from '@/components/form'

type Rights = Extract<BotGrant['rights'], 'read' | 'write'>

/** What a bot may do in a repository, chosen on its row. */
export function RightsChoice({
  repository,
  rights,
  onChange,
}: {
  repository: string
  rights: Rights
  onChange: (rights: Rights) => void
}) {
  return (
    <Select
      aria-label={`What it may do in ${repository}`}
      value={rights}
      onValueChange={(v) => onChange(v as Rights)}
      options={[
        { value: 'read', label: 'Read' },
        { value: 'write', label: 'Read and write' },
      ]}
      // Quiet on a row: its box shows under the pointer.
      className="hover:bg-hover text-meta phone:h-11 -mr-2 h-7 w-auto gap-1 border-transparent px-2"
    />
  )
}
