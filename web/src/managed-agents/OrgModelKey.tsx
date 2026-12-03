import { useId, useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Loader2 } from 'lucide-react'
import { ConfirmDialog } from '@/components/confirm-dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { notifyError, notifySuccess } from '@/lib/errors'
import {
  type ComputerModelKeys,
  type ComputerStatus,
  computerQueryKey,
  removeOrganizationAnthropicKey,
  setOrganizationAnthropicKey,
} from './computer-api'

// The organization's own Anthropic API key: threads that would run on
// OpenComputer's models run on it instead, billed by Anthropic. A member's
// own subscription still comes first. Admins set it; everyone sees whether
// one is set.

const KEY_PREFIX = 'sk-ant-api'

function useModelKeysCache() {
  const queryClient = useQueryClient()
  return async (modelKeys: ComputerModelKeys) => {
    await queryClient.cancelQueries({ queryKey: computerQueryKey, exact: true })
    queryClient.setQueryData<ComputerStatus>(computerQueryKey, (status) =>
      status ? { ...status, modelKeys } : status,
    )
  }
}

export function OrgModelKey({
  modelKeys,
  canManage,
}: {
  modelKeys: ComputerModelKeys
  canManage: boolean
}) {
  const fieldId = useId()
  const setModelKeys = useModelKeysCache()
  const [editing, setEditing] = useState(false)
  const [key, setKey] = useState('')
  const [confirmRemove, setConfirmRemove] = useState(false)
  const current = modelKeys.anthropic
  const malformed = key.trim() !== '' && !key.trim().startsWith(KEY_PREFIX)

  const save = useMutation({
    mutationFn: () => setOrganizationAnthropicKey(key.trim()),
    onSuccess: async (result) => {
      await setModelKeys(result.modelKeys)
      setKey('')
      setEditing(false)
      notifySuccess(
        result.verified === false
          ? "Saved. Anthropic didn't answer, so the key is checked on first use."
          : 'Saved. Threads without a subscription run on this key now.',
      )
    },
  })
  const remove = useMutation({
    mutationFn: removeOrganizationAnthropicKey,
    onSuccess: async (result) => {
      await setModelKeys(result.modelKeys)
      setConfirmRemove(false)
      notifySuccess('Removed. Threads run on OpenComputer credits again.')
    },
    onError: (error) => notifyError("Couldn't remove the key.", error),
  })

  const error = malformed
    ? `That's not an Anthropic API key. It starts with ${KEY_PREFIX}.`
    : save.error instanceof Error
      ? save.error.message
      : null

  return (
    <div className="text-muted-foreground space-y-3 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="text-foreground font-medium">
            {current
              ? `Anthropic API key ending in ${current.last4}`
              : 'No API key'}
          </p>
          <p>
            {current
              ? 'Threads without a subscription run on it, billed by Anthropic.'
              : 'Threads without a subscription run on OpenComputer credits.'}
            {canManage ? null : ' Only an admin can change it.'}
          </p>
        </div>
        {canManage && !editing ? (
          <div className="flex shrink-0 items-center gap-1">
            <Button
              variant="outline"
              size="sm"
              onClick={() => setEditing(true)}
            >
              {current ? 'Replace' : 'Add key'}
            </Button>
            {current ? (
              <Button
                variant="ghost"
                size="sm"
                className="text-muted-foreground hover:text-destructive"
                onClick={() => setConfirmRemove(true)}
              >
                Remove
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>
      {editing ? (
        <form
          className="space-y-2"
          onSubmit={(event) => {
            event.preventDefault()
            if (!key.trim() || malformed) return
            save.mutate()
          }}
        >
          <label htmlFor={fieldId} className="text-foreground block">
            Anthropic API key
          </label>
          <div className="flex flex-wrap gap-2">
            <Input
              id={fieldId}
              type="password"
              autoComplete="off"
              spellCheck={false}
              placeholder="sk-ant-api03-…"
              className="bg-panel h-9 min-w-0 flex-1 font-mono"
              value={key}
              disabled={save.isPending}
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? `${fieldId}-error` : undefined}
              onChange={(event) => {
                setKey(event.target.value)
                if (save.error) save.reset()
              }}
            />
            <Button
              type="submit"
              disabled={save.isPending || !key.trim() || malformed}
            >
              {save.isPending ? (
                <Loader2 className="size-4 animate-spin" aria-hidden />
              ) : null}
              {save.isPending ? 'Checking…' : 'Save'}
            </Button>
            <Button
              type="button"
              variant="ghost"
              disabled={save.isPending}
              onClick={() => {
                setEditing(false)
                setKey('')
                save.reset()
              }}
            >
              Cancel
            </Button>
          </div>
          {error ? (
            <p
              id={`${fieldId}-error`}
              role="alert"
              className="text-destructive"
            >
              {error}
            </p>
          ) : null}
          <p className="text-xs">Stored sealed. Sessions never see it.</p>
        </form>
      ) : null}
      <ConfirmDialog
        open={confirmRemove}
        onOpenChange={setConfirmRemove}
        title="Remove the API key?"
        description="Threads without a subscription run on OpenComputer credits again."
        confirmLabel="Remove"
        destructive
        pending={remove.isPending}
        onConfirm={() => remove.mutate()}
      />
    </div>
  )
}
