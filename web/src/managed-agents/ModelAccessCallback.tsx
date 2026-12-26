import { useEffect, useRef, useState } from 'react'
import { CheckCircle2, CircleAlert } from 'lucide-react'
import { Link, useNavigate, useSearchParams } from 'react-router-dom'
import { Spinner } from '@/components/ui/spinner'
import { Panel, PanelContent } from '@/components/panel'
import { Button } from '@/components/ui/button'
import {
  completeManagedModelAccess,
  getManagedProject,
  putManagedModelAccessBinding,
} from './api'
import { projectEnvironmentMode, projectEnvironments } from './project-context'
import {
  MODEL_ACCESS_PROJECT_KEY,
  MODEL_ACCESS_RETURN_TO_KEY,
} from './byok-config'

// Why the callback cannot even start, read straight from the URL.
function callbackProblem(params: URLSearchParams): string | null {
  const providerError = params.get('error')
  if (providerError) return `OpenAI authorization failed: ${providerError}`
  const state = params.get('state')
  if (!params.get('code') || !state || !state.split('.', 1)[0])
    return 'The OAuth callback was incomplete. Return to the project and try again.'
  return null
}

export default function ModelAccessCallback() {
  const navigate = useNavigate()
  const [searchParams] = useSearchParams()
  const started = useRef(false)
  const problem = callbackProblem(searchParams)
  const [failure, setFailure] = useState<string | null>(null)
  const error = problem ?? failure
  const status = error === null ? 'completing' : 'failed'
  const message = error ?? 'Completing Codex authorization…'

  useEffect(() => {
    if (started.current || callbackProblem(searchParams)) return
    started.current = true
    const code = searchParams.get('code')!
    const state = searchParams.get('state')!
    const connectionId = state.split('.', 1)[0]

    void completeManagedModelAccess(connectionId, code, state)
      .then(async () => {
        const projectId = sessionStorage.getItem(MODEL_ACCESS_PROJECT_KEY)
        if (projectId) {
          const { project } = await getManagedProject(projectId)
          await Promise.all(
            projectEnvironments(projectEnvironmentMode(project)).map(
              (environment) =>
                putManagedModelAccessBinding({
                  projectId,
                  provider: 'openai',
                  environment,
                  enabled: true,
                }),
            ),
          )
        }
        const storedReturnTo = sessionStorage.getItem(
          MODEL_ACCESS_RETURN_TO_KEY,
        )
        sessionStorage.removeItem(MODEL_ACCESS_RETURN_TO_KEY)
        sessionStorage.removeItem(MODEL_ACCESS_PROJECT_KEY)
        const returnTo = storedReturnTo?.startsWith('/projects/')
          ? storedReturnTo
          : '/'
        void navigate(returnTo, { replace: true })
      })
      .catch((error: unknown) => {
        setFailure(
          error instanceof Error
            ? error.message
            : 'The Codex account could not be connected.',
        )
      })
  }, [navigate, searchParams])

  return (
    <div className="mx-auto max-w-xl py-16">
      <Panel>
        <PanelContent className="flex flex-col items-center py-12 text-center">
          {status === 'completing' ? (
            <Spinner size={32} className="text-muted-foreground mb-4" />
          ) : (
            <CircleAlert className="text-destructive mb-4 size-8" />
          )}
          <h1 className="text-lg font-semibold">
            {status === 'completing'
              ? 'Connecting Codex account'
              : 'Codex authorization failed'}
          </h1>
          <p className="text-muted-foreground mt-2 max-w-md text-sm">
            {message}
          </p>
          {status === 'failed' ? (
            <Button asChild className="mt-6" variant="outline">
              <Link to="/">
                <CheckCircle2 /> Return to projects
              </Link>
            </Button>
          ) : null}
        </PanelContent>
      </Panel>
    </div>
  )
}
