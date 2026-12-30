export interface ConnectionCallbackAction {
  label: string;
  href: string;
}

export interface ConnectionCallbackNextStep extends ConnectionCallbackAction {
  title: string;
  description: string;
}

export interface ConnectionCallbackOptions {
  provider: string;
  /** "pending" means the provider is waiting on someone else, such as an org admin. */
  status: "success" | "pending" | "error";
  /** Overrides the default one-line explanation under the heading. */
  message?: string;
  /** The suggested next action; rendered as the primary button. */
  nextStep?: ConnectionCallbackNextStep;
  /** The dashboard root; rendered as a secondary link when present. */
  dashboardUrl?: string;
  /** False where no command in a terminal can have opened the page. */
  terminal?: boolean;
}

/** The look shared by the connection pages: the paper card of the dashboard. */
export const PAGE_STYLE = `    :root {
      color-scheme: light;
      --paper: hsl(40 33% 97%);
      --card: hsl(40 40% 99%);
      --panel-2: hsl(40 22% 94%);
      --ink: hsl(45 8% 8%);
      --muted: hsl(40 5% 38%);
      --border: hsl(40 14% 87%);
      --sans: "Inter Variable", Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      --mono: "Geist Mono Variable", "Geist Mono", ui-monospace, SFMono-Regular, Menlo, monospace;
    }
    * { box-sizing: border-box; }
    body { margin: 0; min-height: 100vh; background: var(--paper); color: var(--ink); font: 14px/1.5 var(--sans); -webkit-font-smoothing: antialiased; }
    header { display: flex; align-items: center; height: 56px; padding: 0 24px; border-bottom: 1px solid var(--border); }
    .brand { color: var(--ink); font: 600 17px var(--mono); letter-spacing: -.02em; text-decoration: none; }
    main { width: min(560px, calc(100% - 32px)); margin: clamp(48px, 12vh, 120px) auto 64px; }
    .card { background: var(--card); border: 1px solid var(--border); border-radius: 6px; }
    .summary { padding: 28px 28px 24px; }
    .status { display: inline-flex; align-items: center; gap: 8px; padding: 3px 9px 3px 7px; border-radius: 3px; background: var(--tone-bg); color: var(--tone); font: 500 12px var(--mono); }
    .status svg { width: 14px; height: 14px; }
    h1 { margin: 16px 0 0; font-size: 24px; font-weight: 600; line-height: 1.25; letter-spacing: -.01em; overflow-wrap: anywhere; }
    .summary p { margin: 8px 0 0; color: var(--muted); font-size: 14px; line-height: 1.6; }
    .next { padding: 20px 28px; border-top: 1px solid var(--border); background: var(--panel-2); }
    .label { color: var(--muted); font: 500 11px var(--mono); letter-spacing: .04em; text-transform: uppercase; }
    h2 { margin: 6px 0 0; font-size: 15px; font-weight: 600; }
    .next p { margin: 4px 0 0; color: var(--muted); line-height: 1.6; }
    .actions { display: flex; flex-wrap: wrap; gap: 8px; padding: 16px 28px; border-top: 1px solid var(--border); }
    .actions:empty { display: none; }
    .button { display: inline-flex; cursor: pointer; font-family: inherit; align-items: center; gap: 6px; height: 34px; padding: 0 14px; border-radius: 4px; border: 1px solid var(--ink); font-weight: 500; font-size: 14px; text-decoration: none; transition: opacity .15s, background .15s; }
    .button svg { width: 14px; height: 14px; }
    .button:focus-visible { outline: 3px solid hsl(45 5% 48% / .5); outline-offset: 1px; }
    .primary { background: var(--ink); color: var(--paper); }
    .primary:hover { opacity: .88; }
    .button:disabled { opacity: .5; cursor: default; }
    .note { margin: 16px 2px 0; color: var(--muted); font-size: 13px; line-height: 1.6; }
    @media (max-width: 520px) {
      header { padding: 0 16px; }
      .summary, .next, .actions { padding-left: 20px; padding-right: 20px; }
      .button { flex: 1 1 100%; justify-content: center; }
    }
`;

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Only absolute http(s) links are rendered; anything else is dropped. */
function safeHref(value: string | undefined): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:"
      ? escapeHtml(url.toString())
      : undefined;
  } catch {
    return undefined;
  }
}

export function renderConnectionCallback(
  options: ConnectionCallbackOptions,
): string {
  const provider = escapeHtml(options.provider);
  const success = options.status === "success";
  const pending = options.status === "pending";
  const title = success
    ? `${provider} connected`
    : pending
      ? `${provider} approval requested`
      : `${provider} connection failed`;
  const eyebrow = success
    ? "Connection complete"
    : pending
      ? "Approval pending"
      : "Connection incomplete";
  const message = options.message
    ? escapeHtml(options.message)
    : success
      ? `OpenComputer can now use ${provider} within the connection's configured scope.`
      : pending
        ? `OpenComputer is waiting for an administrator to approve the ${provider} connection. Once they do, connect again.`
        : `OpenComputer could not finish connecting ${provider}. Go back to where you started and try again.`;
  const dashboardHref = safeHref(options.dashboardUrl);
  const nextHref = success ? safeHref(options.nextStep?.href) : undefined;
  const nextStep =
    nextHref && options.nextStep
      ? `<section class="next" aria-labelledby="next-title">
        <div class="label">Next step</div>
        <h2 id="next-title">${escapeHtml(options.nextStep.title)}</h2>
        <p>${escapeHtml(options.nextStep.description)}</p>
      </section>`
      : "";
  const actions: string[] = [];
  if (nextHref && options.nextStep) {
    actions.push(
      `<a class="button primary" href="${nextHref}">${escapeHtml(options.nextStep.label)}<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 8h10M9 4l4 4-4 4"/></svg></a>`,
    );
  }
  // One call to action: with a next step, the dashboard stays on the wordmark.
  if (dashboardHref && !actions.length) {
    const label = success || pending ? "Open dashboard" : "Back to dashboard";
    actions.push(`<a class="button primary" href="${dashboardHref}">${label}</a>`);
  }
  const brand = dashboardHref
    ? `<a class="brand" href="${dashboardHref}" aria-label="OpenComputer dashboard">opencomputer</a>`
    : `<span class="brand">opencomputer</span>`;
  const note = options.terminal === false
    ? ""
    : success
      ? "Started from the terminal? It picks up the connection on its own, so you can close this tab."
      : pending
        ? "Started from the terminal? You can close this tab and run the connect command again once the request is approved."
        : "Started from the terminal? It shows the details there.";
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="color-scheme" content="light">
  <meta name="referrer" content="no-referrer">
  <title>${title} · OpenComputer</title>
  <style>
    :root {
      --tone: ${success ? "hsl(142 68% 27%)" : pending ? "hsl(35 90% 30%)" : "hsl(0 65% 42%)"};
      --tone-bg: ${success ? "hsl(142 44% 92%)" : pending ? "hsl(43 80% 91%)" : "hsl(0 66% 95%)"};
    }
${PAGE_STYLE}  </style>
</head>
<body>
  <header>${brand}</header>
  <main>
    <div class="card">
      <section class="summary" aria-live="polite">
        <span class="status">${
          success
            ? `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 8.5l3 3 6-7"/></svg>`
            : `<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M8 4v5M8 12h.01"/></svg>`
        }${eyebrow}</span>
        <h1>${title}</h1>
        <p>${message}</p>
      </section>
      ${nextStep}
      <div class="actions">${actions.join("")}</div>
    </div>
    ${note ? `<p class="note">${note}</p>` : ""}
  </main>
</body>
</html>`;
}

/**
 * Work 080, Slack-native: the Connect page a Slack thread's Grant button opens. Its script reads
 * the one-time link from the URL fragment into the form; `nonce` allows only that script.
 */
export function renderSlackConnectPage(nonce: string, goneMessage: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="color-scheme" content="light">
  <meta name="referrer" content="no-referrer">
  <title>Connect a service · OpenComputer</title>
  <style>
    :root { --tone: hsl(45 8% 8%); --tone-bg: hsl(40 22% 94%); }
${PAGE_STYLE}  </style>
</head>
<body>
  <header><span class="brand">opencomputer</span></header>
  <main>
    <form class="card" method="post" id="f">
      <section class="summary">
        <span class="status"><svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6.5 9.5l3-3M7 4.5l1-1a2.8 2.8 0 0 1 4 4l-1 1M9 11.5l-1 1a2.8 2.8 0 0 1-4-4l1-1"/></svg>From Slack</span>
        <h1>Connect a service</h1>
        <p id="m">Sign in to the service to connect it. The connection is yours, tied to your Slack account, and granted to the thread that asked.</p>
      </section>
      <div class="actions" id="a"><input type="hidden" name="org"><input type="hidden" name="link"><button class="button primary" type="submit" id="b" disabled>Continue<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 8h10M9 4l4 4-4 4"/></svg></button></div>
    </form>
    <p class="note">You can close this tab once you are connected; the thread continues in Slack.</p>
  </main>
  <script nonce="${nonce}">(function(){var h=new URLSearchParams(location.hash.slice(1)),f=document.getElementById("f");var o=h.get("org"),l=h.get("link");if(!o||!l){document.getElementById("a").style.display="none";document.getElementById("m").textContent=${JSON.stringify(goneMessage)};return}f.org.value=o;f.link.value=l;history.replaceState(null,"",location.pathname);document.getElementById("b").disabled=false;f.addEventListener("submit",function(){document.getElementById("b").disabled=true})})();</script>
</body>
</html>`;
}
