# Rig: a Slack file passed on by the platform (029 S5)

Throwaway. It answers one question: may the platform pass a Slack file's bytes to the machine without a file message
getting slower than it is now, when the machine fetches the file from Slack itself? No pull request; delete the branch after.

One Worker, `devin-s5-files`, with one Durable Object class. `POST /accept` starts a download in the actor, as the Slack
actor would on accepting a message. `GET /file` asks a second actor (the check of who asks), then takes the bytes from the first.
With `via`, the actor instead starts the download in an object of a second class, `Carrier`, made beside the hosts as `besideHosts`
(#1762) makes them, and `GET /file` goes straight to that object. `new` is an object made for this one file; `awake` one object kept for all.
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

The objects beside the hosts are a second set, on the same deployment (deploy only while no run is going: it clears the actors' memory):

```sh
RIG_KEY=… node time.mjs https://devin-s5-files.<subdomain>.workers.dev 60 beside | tee s5-beside.tsv
```

Its actors are in `weur` and `wnam`. `awake` and `new` on the first two lines say where the objects beside the hosts ran: eastern
North America (`IAD`, `ATL`, `EWR`) is right; `new` is one more object, not a timed one. About 12 minutes too, or 1 minute for 5 rounds. The first set is about 12 minutes, and about 6 GB downloaded; a p95 needs the 60 rounds. For a first look give `5` in place of `60` (1 minute).

A third set times the runner being told of the file ahead of its message, so that it asks while the message is still on its way. Same
deployment, nothing to deploy again; about 10 minutes:

```sh
RIG_KEY=… node time.mjs https://devin-s5-files.<subdomain>.workers.dev 60 ahead | tee s5-ahead.tsv
```

Its p50 and p95 are what the message waits for the file, 0 when the file is there first; `first byte` is still from the GET. 100 and 150 ms
are estimates of accept to the runner having the notice. It passes when both are no more than `direct`.

The fourth and last set times the shape with no object in the way: the message carries, per file, the address and the token sealed to the
edge (`seal.js`); a stateless route checks the machine's key, opens the seal and passes Slack's answer on. It needs a new deployment
(`npx wrangler@4 deploy`; the secret stays). About 5 minutes and 1.7 GB:

```sh
RIG_KEY=… node time.mjs https://devin-s5-files.<subdomain>.workers.dev 60 sealed | tee s5-sealed.tsv
```

`time.mjs` is changed, so copy it again. It passes when `sealed` is no slower than `direct` at every size, p50 and p95; `direct, again` shows
how far two equal ways differ by chance. **Only if it passes**, once more with 15 s of quiet before each sealed GET, as file messages are
rare and the edge may then have no connection to Slack open (about 50 minutes): the same line with `60 sealed 15`, to `s5-sealed-idle.tsv`.
What a machine can do with a seal it holds is in `seal.test.mjs` (`node --test seal.test.mjs`).

Send back the whole output. Its first two lines say where the edge and the actors ran: if an actor is not in the region it is
named for (`enam`, `weur`), say so. `failed` at the end should be 0.

## Read

- `direct` is today's way. Each `platform` way is held against it at the same size.
- 243 and 344 ms are production's p5 and p50 from accepting a file message to the runner having it.
- `direct` is not what people feel today, which is 130/593 ms (p50/p95, 63 file messages in 14 days): it lacks Slack's own time
  to a first byte. The `beside` rows asked after 243 and 344 ms are the ones that stand for production: the runner's GET finds no
  connection open. `connection open` is not a case that happens (work 211, S5).
- `early` in `held`: the GET reached the object before the actor's call did, and waited for it.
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
