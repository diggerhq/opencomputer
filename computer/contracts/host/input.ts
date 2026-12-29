// What a session's input is, beside the `params` of an `api` frame (frames.ts). The gateway writes it and the runner
// reads it; the host carries it as given, so it is in no hash and changes with neither a protocol number nor a stopped
// runner. A new form is sent only to a runner whose report names the feature for it.
//
// What only the gateway may say of an input is here, never in `params`, which any caller of the API writes.

/** A file by a reference that lasts. Who may read it is resolved when it is read, so there is no signed URL here. */
export interface FileRef9 {
  ref: string;
  name: string;
  mimetype: string;
  bytes: number;
}

/** Who sent it, by the id their surface has of them; who they are on the platform is the frame's `actor`. */
export interface Sender9 {
  id: string;
  name?: string;
}

/** A message, a command or an answer from any surface, said the same way whichever it was. */
export type TypedInput9 =
  | {
      kind: 'message';
      /** As the person wrote it. */
      original: string;
      /** What they said, for people to read: the people it mentions by name, without `!!` or a model tier, and nothing anyone else wrote. */
      words: string;
      /** As the model reads it, whole. Empty: the message was only an order to the session (`+smart`), and the model gets nothing. */
      text: string;
      /** `addressed`: the message is to the agent, not only said near it. `mentionedInline`: it names the agent only mid-message, so perhaps not to it. */
      sender: Sender9 & { addressed: boolean; mentionedInline?: boolean };
      /** Messages held since the last turn, and ones linked in this one, as other people's words. */
      context?: Array<{ kind: 'held' | 'linked'; author: string | null; text: string; at?: string; files?: FileRef9[] }>;
      files?: FileRef9[];
    }
  | { kind: 'command'; original: string; name: string; args: string; sender: Sender9 }
  | { kind: 'answer'; askId: string; value: string; sender: Sender9 };

/** A file of a Slack message, as Slack gives it. */
type SlackFile9 = Record<string, unknown>;

export type ApiInput9 = {
  /** Whether who sent it has the owner's rights here (settings, prompt answers). Decided by the gateway: `driver` when the owner is not known. */
  authority: 'owner' | 'driver';
} & (
  | {
      as: 'typed';
      input: TypedInput9;
      /** Until 10, the original request's journal identity when a Slack turn goes typed. */
      requestHash?: string;
    }
  /** Until 10, and only for a session delivered to Slack: the message or the press as Slack has it. */
  | {
      as: 'slack-turn';
      turn: { userId: string; ts: string; files?: SlackFile9[]; mentioned?: boolean; mentionedInline?: boolean; context?: unknown[]; linked?: unknown[] };
      /**
       * A pass per file of it, by file id, that the session's own key trades for the bytes at `POST
       * /sessions/{id}/slack-file`. New at each delivery and short-lived, so beside the turn, whose hash tells a retry.
       * A file with none cannot be fetched.
       */
      passes?: Record<string, string>;
    }
  | { as: 'slack-press'; press: { userId: string; value: string } }
);
