// A Slack file as the event carries it.

/** A Slack file as the event carries it; the runner downloads it with the bot token. */
export interface CalvinSlackFile {
  id: string;
  name?: string;
  title?: string;
  mimetype?: string;
  filetype?: string;
  size?: number;
  url_private?: string;
  url_private_download?: string;
  /** The file's page in Slack, which people open (design 022, 5.3): the app links a person's file there until its copy can be read. */
  permalink?: string;
}
