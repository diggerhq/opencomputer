/** What letting a bot write to a repository lets everyone who talks to it do there. Said wherever it is given. */
export const WriteWarning = () => (
  <>
    Anyone who can talk to it can have it push, approve and merge there. What it
    pushes runs that repository’s CI, with its secrets.
  </>
)
