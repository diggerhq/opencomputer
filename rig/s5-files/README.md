# Rig: a Slack file passed on by the platform (029 S5)

Throwaway. It answers one question: may the platform pass a Slack file's bytes to the machine without a file message
getting slower than it is now, when the machine fetches the file from Slack itself? No pull request; delete the branch after.

One Worker, `devin-s5-files`, with one Durable Object class. `POST /accept` starts a download in the actor, as the Slack
actor would on accepting a message. `GET /file` asks a second actor (the check of who asks), then takes the bytes from the first.
Slack is played by a fixed public file on S3 in us-east-1, so no Slack token is needed.

## Run

Deploy from this directory, with the development account's token (never production's):

```sh
export RIG_KEY=$(openssl rand -hex 24)
export CLOUDFLARE_API_TOKEN=<development account>
npx wrangler@4 deploy                                  # prints the Worker's URL
printf %s "$RIG_KEY" | npx wrangler@4 secret put RIG_KEY
```

Time it from a machine in Azure `eastus`, where the hosts are (Node 20 or later, no packages; copy `time.mjs` and `RIG_KEY` there):

```sh
RIG_KEY=… node time.mjs https://devin-s5-files.<subdomain>.workers.dev 60 | tee s5-files.tsv
```

About 12 minutes, and about 6 GB downloaded; a p95 needs the 60 rounds. For a first look give `5` in place of `60` (1 minute).

Send back the whole output. Its first two lines say where the edge and the actors ran: if an actor is not in the region it is
named for (`enam`, `weur`), say so. `failed` at the end should be 0.

## Read

- `direct` is today's way. Each `platform` way is held against it at the same size.
- 243 and 344 ms are production's p5 and p50 from accepting a file message to the runner having it.
- `held` counts what the GET found: `ready` (all of it had arrived), `pending` (on its way), `none` (not started).
- It passes when `asked after 243 ms` and `asked after 344 ms` are no slower than `direct`, p50 and p95, in the regions actors run in.
- Not in it: api-edge's own check of the key, and Slack's own time to a first byte, which is likely longer than S3's. The
  second makes `not started early` and `direct` look faster than they are, by the same amount.

## Delete after

```sh
npx wrangler@4 delete --name devin-s5-files            # the Worker, its secret and its actors' storage
git push origin --delete rig/s5-files
```

Delete the machine too, if one was made for this.
