/** What letting a bot write to a repository lets everyone who talks to it do there. Said wherever it is given. */
export const WriteWarning = () => (
  <>
    <span className="text-status-pending block">
      Anyone who can talk to it can ask it to write there.
    </span>
    <span className="mt-1 block">
      It can push, and open, approve and merge pull requests, as far as the
      branch rules allow.
    </span>
    <span className="mt-1 block">
      Its approval counts as a review: where one is enough, someone can have it
      merge their own pull request.
    </span>
    <span className="mt-1 block">
      It can’t change workflow files, but what it pushes runs the ones that are
      there, with their secrets. A person’s thread may run it later too.
    </span>
  </>
)
