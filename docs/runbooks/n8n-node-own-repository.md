# Giving a product's n8n node its own repository

How to move a product's n8n connector to the "mirror" model, and release it. Written on
2026-12-03, right after doing it for GoCertius (2.1.3). The why and the design are in
[`docs/n8n-adapter-contract.md`](../n8n-adapter-contract.md) → "Node versions" and
"The node's own repository"; this is the procedure.

**Status.** The three products are done: each node is published from its own repository.
GoCertius 2.1.3 on 2026-12-03 from `g-digital-by-Garrigues/n8n-nodes-gocertius`; EAD
Enterprise Suite 2.1.2 and EAD Factory 1.5.1 on 2026-12-14, from
`g-digital-by-Garrigues/n8n-nodes-ead-enterprise-suite` and
`g-digital-by-Garrigues/n8n-nodes-ead-factory`. Hugo decided on 2026-12-14 not to wait
for n8n's review of GoCertius before doing the other two, because generation has changes
pending that add and change tools and they should not ride the first release from a new
repository. The three are waiting for n8n's review: on 2026-12-14 its public catalogue
still lists 2.0.0, 2.0.0 and 1.4.0. Next: generation's version for the three products.
n8n picks up a new npm version by itself: there is nothing to submit or announce, for
EAD Factory either (Hugo, 2026-12-14, asked because n8n's message of September had said
"let us know and we will re-review").

## What the model is, in five lines

- The node's code stays in the MCP repo, in `n8n-node/`. Generated; never hand-edited.
- The mirror repository is an exact copy of that folder, at its root. Never hand-edited.
- The node is published to npm **from the mirror** (n8n follows the npm provenance).
- The MCP repo's tag publishes the server and leaves the node out; the mirror's tag
  publishes the node and nothing else.
- The publish stops unless the mirror is byte-identical to the folder.

## What only Hugo can do or decide — ask, do not assume

| What | When |
|---|---|
| Go-ahead to start a product, and again before the two tags | Start; step 7 |
| Approve the README front page (`about/<mcp>.md`) and the n8n rewordings | Step 1 |
| Create the mirror repository, or tell you to | Step 2 |
| Add the mirror to the org secrets `DOCKERHUB_USERNAME` and `DOCKERHUB_TOKEN` | Step 2 |
| Add the npm trusted publisher (it expires after 2 days unused) | Step 6 |

## Steps, per product

Kept as the procedure for a fourth product, and as the record of how the three were
done. `<mcp>` is the product's name in `mcp-pipeline.yaml` (`ead-factory`); `<mirror>` is
its node's repository (`n8n-nodes-ead-factory`); `<repo>` is its MCP repository
(`EAD-Factory-MCP`). Commands run from the pipeline root unless a directory is named.
When the server does not change, the version is a patch (Suite 2.1.2, EAD Factory 1.5.1).

### 1. Pipeline PR — merge it first

1. `mcp-pipeline.yaml`: add under the product
   `n8n_mirror_repo_url: "https://github.com/g-digital-by-Garrigues/<mirror>"`.
2. `templates/n8n-adapter/about/<mcp>.md`: the README's opening. Commercial copy, in
   English, for an n8n user. Sources: the About of the MCP repository on GitHub and the
   brand kit (`~/00-Proyectos/00-Activos compartidos/`, read its README first; the text of
   the leaflets is under `texto/`). No "MCP", no provenance, no operation counts. Model:
   `about/gocertius.md`. **Show it to Hugo before merging.**
3. `templates/n8n-adapter/wording/<mcp>.json`: one entry per text listed under "What you
   will find" below. Keep the fragment as small as the sentence allows; use `whole` only
   for a text that is about the server from end to end. Model: `wording/gocertius.json`.
   The build also stops on every sentence that names a tool the node does not have
   (contract, rule 12): each gets an entry too, with `absent` naming the tool. Take the
   pointer out or redirect it to an operation the node has; do not add a claim you have
   not checked against what the node does. **Show the rewordings to Hugo before merging.**
4. `tests/unit/adapters/n8n-adapter/n8n-mirror.test.ts` → "the real registry" pins which
   products have a mirror; extend it.
5. PR, CI green, merge, confirm `ci` on `main`.

From this merge on, a tag on the MCP repo no longer publishes the node. Harmless, but do
not tag the MCP repo until step 7.

### 2. The mirror repository

```bash
gh repo create g-digital-by-Garrigues/<mirror> --public --disable-wiki \
  --homepage "<product site>" --description "<one line, from the MCP repo's About, for n8n>"
gh repo edit g-digital-by-Garrigues/<mirror> --enable-projects=false \
  --add-topic n8n,n8n-community-node-package,n8n-nodes,digital-trust,eidas
```

Ask Hugo to add it to the two Docker Hub org secrets, then check:

```bash
gh api repos/g-digital-by-Garrigues/<mirror>/actions/organization-secrets --jq '.secrets[].name'
# must list BOT_PAT, DOCKERHUB_TOKEN and DOCKERHUB_USERNAME
```

### 3. The bump in the MCP repo — follow `release-checklist.md` steps 0 to 8, do NOT tag

- The release note is required. Its `N8N_UPGRADE` span becomes the README's "Upgrading"
  section: no "MCP", fields named as n8n shows them (`API Base URL`, `User Key`), and say
  which operations stay on node version 1.
- `/prep-mcp <mcp> --skip-tag` needs **npm 11 or later** on your machine (it writes the
  node's lockfile). It refuses to finish while any text still says "MCP", and lists them.
- Before opening the PR:

```bash
# Re-running the adapter must change nothing:
pnpm tsx src/adapters/n8n-adapter/run-adapter-build.ts <mcp> <version> pending-to-publish/<mcp> /tmp/check false
git -C pending-to-publish/<mcp> status --short            # empty
pnpm tsx src/gates/run-track-b-layer-1.ts <mcp> /tmp/check /tmp/check/.spec.json   # passed: true, 8 checks
# The folder as a repository, on the CURRENT Node LTS (not the Node the pipeline pins):
docker run --rm -v "$PWD/pending-to-publish/<mcp>/n8n-node":/src:ro node:<lts> bash -lc \
  'mkdir -p /home/node/w/p && cd /home/node/w/p && cp -R /src/. . && npm ci && npm run lint && npm run build'
# lint: 0 errors (warnings are expected); build: "Build successful"
```

- PR, CI green, merge. The MCP repo's `main` now declares the new version, untagged.

### 4. Fill the mirror

```bash
git clone https://github.com/g-digital-by-Garrigues/<mirror>.git ../../<mirror>   # beside the other clones
pnpm tsx src/adapters/n8n-adapter/sync-n8n-mirror.ts <mcp> ../../<mirror>
pnpm tsx src/adapters/n8n-adapter/sync-n8n-mirror.ts --verify pending-to-publish/<mcp>/n8n-node ../../<mirror>
# in the mirror checkout: commit (no "MCP" in the message — the history is public), push main
gh run list -R g-digital-by-Garrigues/<mirror> --workflow ci.yml --limit 1      # wait for success
```

`pending-to-publish/<mcp>` must be on the merged `main` of step 3 when you sync. The
first push goes straight to `main` (the repository is empty); later syncs can be PRs.

### 5. Rehearse from the mirror

```bash
gh workflow run publish.yml -R g-digital-by-Garrigues/<mirror> -f version=<version> -f dry_run=true
```

Green, and in it: "Track A — Layer 3" success (the Docker Hub secrets reach the mirror),
"Verify the node's repository holds exactly what is about to be published" success (a
step of the job "Generate n8n adapter tree (Track B)": its log says "The mirror holds
exactly the node that is about to be published."), and "Publish n8n community node"
success, with `"dry_run":true` in its result line. Everything of the server is skipped. Do not go on
with anything else.

### 6. npm — Hugo, right before publishing

npmjs.com → package `@g-digital/<mirror>` → Settings → Trusted publishing → add:
GitHub Actions · organization `g-digital-by-Garrigues` · repository `<mirror>` · workflow
`publish.yml` · environment empty · **Allow npm publish: checked** (new configurations do
not allow it by default) · Allow npm dist-tag: unchecked. Do not delete the existing one.
"Publishing access" does not need touching.

### 7. The two tags, in this order — with Hugo's go-ahead

```bash
# a) MCP repo: from main == origin/main, clean
git -C pending-to-publish/<mcp> tag v<version> && git -C pending-to-publish/<mcp> push origin v<version>
#    wait for its run. Expected failures: "MCP Official Registry" (see below) and "Smithery".
# b) mirror: from main == origin/main, clean
git -C ../../<mirror> tag v<version> && git -C ../../<mirror> push origin v<version>
#    wait for its run: 14 jobs green, the last real one "Publish n8n community node".
```

### 8. Validate — and wait before concluding anything

npm keeps a new version in a "validating" state for several minutes: the metadata and
`latest` appear first, the `.tgz` answers 404 for up to ~8 minutes more, and the pipeline
reports the target as published as soon as `npm publish` exits 0. **Do not conclude "it
did not publish" before ten minutes.**

```bash
curl -s https://registry.npmjs.org/@g-digital%2f<mirror>/<version> | jq '{repository, homepage, bugs, description, by: ._npmUser}'
#   repository/homepage/bugs → the mirror; by: GitHub Actions, with a trustedPublisher
curl -s "https://registry.npmjs.org/-/npm/v1/attestations/@g-digital%2f<mirror>@<version>" \
  | jq -r '.attestations[] | select(.predicateType=="https://slsa.dev/provenance/v1") | .bundle.dsseEnvelope.payload' \
  | base64 -d | jq '.predicate.buildDefinition | {repo: .externalParameters.workflow.repository, commit: .resolvedDependencies[0].digest.gitCommit}'
#   repo → the mirror; commit → `git -C ../../<mirror> rev-parse v<version>^{commit}`
docker run --rm node:24 npx -y @n8n/scan-community-package@<scanner> @g-digital/<mirror>@<version>
#   <scanner>: the version the gate ran — it is in the gate's evidence and in
#   `pnpm list @n8n/scan-community-package` (1.5.1 on 2026-12-14). Without a version, npx runs n8n's beta.
#   "Fetched source from github.com/g-digital-by-Garrigues/<mirror>@…" and "passed all security checks"
gh workflow run publish.yml -R g-digital-by-Garrigues/<repo> -f version=<version> -f step=mcp-publisher
#   the registry always fails the first time (it looks for the npm version before npm serves it)
```

Then install the published package in the local n8n and look at it in the editor
(memory: "Entornos de prueba n8n/MCP", "Verificar en la UI real de n8n"): a saved node
keeps its retired operations and reads "node version 1 (Latest version: 2)"; a node added
from the panel is version 2 and does not offer them.

## What you will find (dry run of 2026-12-03, sources at Suite 2.1.1 / EAD Factory 1.5.0)

The Suite's part below is done (2.1.2); it stays as the record of what was reworded.

Both products already have their retired operations recorded, and both compile with
n8n's CLI. Texts that mention MCP and need a `wording` entry or a rewrite:

**EAD Enterprise Suite** (90 operations + 5 kept on version 1, 8 resources)

| Where | Text |
|---|---|
| node description | "MCP server for EAD Enterprise Suite - signatures, evidence, notifications, dossiers via AI agents." — about the server throughout: `whole` |
| `evidence_delete` | "Irreversible from the MCP." — GoCertius: "Irreversible from this connector." |
| `session_login` | the whole text, about the server and its `MCP_AUTH_USER_KEY` — reuse GoCertius's entry word for word: it says what the node does (see "Closed") |
| AI-agent guide (`docs/ai-agent-system-prompt.md`) | nothing to reword, but know what it is: one guide shared with GoCertius, so the Suite's repository carries a text that names both products and describes GoCertius's certified chats, marked as such |
| release note, n8n span | the large-evidence row ("use the EAD Enterprise Suite MCP server locally, or the web app") and the two credential rows naming `MCP_API_BASE_URL` / `MCP_AUTH_USER_KEY` |

**EAD Factory** (59 operations + 1 kept on version 1, 3 resources, OAuth2 credential, no AI-agent guide)

| Where | Text |
|---|---|
| `generate_evidence` | "…or for continuity with the legacy EAD-Factory-MCP integration." |
| `evidence_multipart_upload_start` | "…so a multipart upload cannot be finished through MCP tools." and "For a file the server can ingest (up to MCP_FILE_MAX_BYTES), use evidence_create_sealed with a FileInput file instead." |
| `notification_document_add`, `notification_document_upload_url_create` | "No MCP tool uploads notification attachments, so this PUT is always yours." |
| release note, n8n span | "…helper inside the MCP server that follows the platform's redirect…" |

All four are in `wording/ead-factory.json` since step 1 (2026-12-14); the release note is
rewritten in step 3. Two things the dry run had not seen came up in step 1, and both
were the pipeline's own:

- the README's AI-agent lines and its "Credentials" section were written for GoCertius
  and the Suite — see rule 4 and "The node's own repository" in the contract;
- n8n's current lint failed the node on `no-hardcoded-secrets` (the per-manager table),
  with the pipeline's gate green — see "What went wrong" below.

EAD Factory's node description comes from `n8n_connector_description` and is clean. Its
credential `documentationUrl` (the lead form n8n refused) becomes the mirror's README by
construction. Several of its texts describe what "the server" can do; in the node, check
what the operation really does before rewording — run it. `session_login` on GoCertius
had not worked from n8n since it was added, and it was the rewording that found it.

## Open — raise with Hugo, do not decide

- **`File URL` does nothing in n8n, on two operations of GoCertius and the Suite**
  (found 2026-12-15; it is in the published 2.1.3 and 2.1.2). `evidence_create` and
  `signature_request_add_document` show a `fileUrl` field whose text says the file is
  downloaded and uploaded for you. That is what the server's tool does, in its own
  code. The node makes the one REST call and sends `fileUrl` in its body; the backend
  does not know the field (no `fileUrl` anywhere in its source) and lets it through
  unread (its body validation runs with class-validator's defaults, which accept
  unknown properties). So the record is registered and never gets its bytes, and the
  user believes the node uploaded them; a signature document in that state stays
  PENDING and blocks activation. Read in the code, not run: both products' API here is
  production. Ways out: hide the field from the node (a field going away — to weigh
  against n8n's rule on saved workflows, although a saved value never did anything), or
  keep it and say in its text what happens. Behind it there is a general gap: an input
  that a marked custom tool handles in its own code is not an input of the REST call,
  and nothing tells the adapter which is which. Hugo's to decide; generation's to
  declare if a mechanism is wanted.

- **Two of n8n's lint warnings stay, and one of them is a decision.** With n8n's `stable`
  rules the three nodes carry 68 / 63 / 40 warnings (GoCertius / Suite / EAD Factory),
  down from 99 / 99 / 41; none blocks, and n8n accepted nodes that carried them.
  - `credential-unnecessary-password` (1 / 1 / 0): a false positive on the User Key
    field. Nothing to do.
  - `open-ended-node-fields` (67 / 62 / 40): every optional JSON field shown outside
    "Additional Fields" — in GoCertius and the Suite, almost all of them the `page` /
    `filter` / `order` of the list operations. Moving them changes where n8n stores
    their value, so it needs a new node version, and the old versions would keep the
    warning; and which fields may be hidden is an allowlist on purpose, because EAD
    Factory's schemas declare as optional fields its API requires. n8n's next release
    adds `non-required-fields-in-collection` (148 / 144 / 95), which asks for the same
    thing of every optional field. Whether to do it, and when, is Hugo's; it needs
    truthful `required` from generation first. The reasoning is in "Which scanner
    version the `official_linter` gate runs" in the contract.
- **EAD Factory's node does not offer "send" for a notice — and it could.** It prepares
  one (request, documents, recipients), reads its status and gets its certificate. This
  runbook used to say "send is not a single REST call on that platform". That was
  wrong, and written without reading the code: generation's `notification_request_send`
  makes one call, `POST /api/v1/private/notifications/requests/{requestId}/activate`,
  and then waits for the result by polling. The node lacks it only because that custom
  tool carries no `// n8n-http:` annotation. Asked of generation: the annotation, with
  a description that is true for both a server that waits and a node that does not.
  Until then the README says "prepare", not "send"; the package description generation
  declares says "send certified notifications".
- Several of EAD Factory's descriptions send the reader to tools the node does not have
  (`notification_request_send`, `evidence_create_sealed`, `signature_request_full`,
  "the composite tools"). They do not say "MCP", so the build accepts them. Generation's
  text: the first is solved by the point above, the rest are asked of generation.
- **The local n8n shows an older package version than the one installed** (seen
  2026-12-14): "Package version 1.5.0" (and 2.1.1 for the other two) while 1.5.1, 2.1.2
  and 2.1.3 are what runs. The upgrades were done with `npm install` inside the
  container, which n8n's own record of community packages does not see. To read the
  installed version, look at `nodes/package.json` in the container.
- **Smithery accepts none of the three** — pending fix, #285. GoCertius and the Suite
  get a 403 (Smithery removed updates by this path); EAD Factory is refused before that,
  with `400 Invalid config schema: cannot have more than 20 properties`: the pipeline
  sends every variable the server declares (24), and the other two send 19. It is why
  every MCP-repo tag run of step 7 ends red.
- **When the notice service refuses a request, the user sees n8n's generic text, not the
  service's reason** — not looked into. It came up on 2026-12-14 with a test that was
  not repeatable and was read as a platform fault: the saved workflow `testEfNotif150`
  used a fixed request ID and added the same recipient each time; the notice service
  refuses a recipient the request already holds
  (`NotificationWrongRecipientsByRequestIdException`), n8n showed "Your request is
  invalid or could not be processed by the service", and it was reported as "the
  platform's" before anyone read the service's code. It had "worked on 2026-11-28"
  because that was the first run. Nothing was wrong in the node or the platform. The
  workflow now generates its request ID on each run, and two runs in a row succeed,
  "Add Receiver" included; every run leaves one draft request on INT, never sent.

## Closed since this was written

- **No text of the node sends its reader to a tool the node does not have**
  (2026-12-15; Hugo, on the EAD Factory descriptions that pointed at
  `notification_request_send`: "tienes disponible el código de generación y de la
  factoría, no sé por qué no lo analizas"). Analysed: the sentences are right where
  they were written — on the server those tools exist — and wrong in n8n, so adapting
  them is ours. 30 operations of the three published nodes had one (EAD Factory 11,
  GoCertius 9, the Suite 10): `evidence_create_sealed`, `signature_request_full`,
  `session_info`, `evidence_upload`, the Suite's large upload, and
  `notification_request_send`. Each now has its entry in `wording/<mcp>.json`, and the
  build stops on the next one. Rule 12 of "What the gate enforces" in the contract.
  They reach users with each product's next node version.

- **The gate now lints what n8n lints, and believes the answer** (2026-12-15; Hugo:
  "pues hagamos lo mismo"). The compile step builds the node and runs n8n's rules over
  `package.json` and every `.js` npm would publish — the second leg of n8n's review,
  which until now was only seen after publishing. Doing it turned up a hole in the
  first leg: an error from a rule without a plugin prefix (`no-console`, which n8n
  sets to `error`), or a scan n8n's tool could not finish, was read as "nothing
  blocking" and passed. Both now fail, with tests on known-bad trees. Rules 10 and 11
  of "What the gate enforces" in the contract.
- **Three of the lint warnings** (2026-12-15; Hugo: "si podemos dejarlo bien
  arreglémoslo"). Under its resource an operation is named by its action ("Create"
  under Evidence; the whole name stays as the action); the node and its credential
  declare a light and a dark icon; and the actions panel no longer reads "Em assign case
  file relationship" for EAD Factory, because the action goes without the manager's
  initials. No dropdown default moved. The dark icon had been waiting on us since July:
  generation shipped both logos then (generator issue #86). They reach users with each
  product's next node version; nothing is published for them alone. Rules 8 and 9.
- **A tool's REST annotation is read from its whole opening comment** (2026-12-15).
  The adapter read the first 8 lines of each tool file. `session_info` had been out of
  the GoCertius and Suite nodes since July (1.5.0 / 1.6.0) because its annotation sat on
  line 9 — explained at the time, wrongly, as a tool that had lost its annotation —
  and generation's next propagation moves `dossier_certify`'s to line 10: the build
  refused it in a rehearsal. `session_info` now stays out by a written decision instead
  of by accident. "Generator obligations", item 1, in the contract.
- **A failed install in the compile step says why** (2026-12-15). On 2026-12-14 three
  runs failed in the same minute with a report made of deprecation warnings; a re-run
  passed and the cause was never seen. The report now carries the end of each output
  stream. The step also installs without dependency build scripts, which it never
  needed.
- **The gate's copy of n8n's lint was months old** (2026-12-14; Hugo: "actualiza la
  versión fijada y a medir"). It ran scanner `0.27.1` (rules `0.25.0`) against n8n's
  `stable` `1.5.1`, and passed a node n8n's current lint failed. It now follows n8n's
  `stable` tag, says in its evidence which rules it ran, fails on the old-style table
  that started this, and a weekly job goes red when the tag moves on. The three nodes
  pass with 0 errors and the build generates byte for byte what it did. How it was
  measured and how to refresh it next time: "Which scanner version the `official_linter`
  gate runs" in the contract.
- **The look in n8n's editor for the Suite's 2.1.2 and EAD Factory's 1.5.1** (2026-12-14),
  owed since both were published with the browser session expired. Both are right. A
  saved node reads "node version 1 (Latest version: 2)" and keeps its retired operation
  in the dropdown (Suite: "Delete Case File", 5 operations under Case File; EAD Factory:
  "NM Create Document Download Url", 8 under Notice Manager). A node added from the
  panel is "version 2 (Latest)" and does not offer it (Suite: 90 actions, 8 resources,
  Evidence preselects "Create Evidence"; EAD Factory: 59 actions, 7 under Notice
  Manager). EAD Factory's credential form shows the OAuth2 fields and its "docs" link
  opens the README's "Credentials" section; "Connection tested successfully".
- **`session_login`** (2026-12-03; Hugo: "arregla login session"). It answered 401 from
  the node on GoCertius and on the Suite since 2.0.0, with a credential that worked for
  everything else: the node posted to its own sign-in endpoint a second time, without the
  key. The node now answers it with the session it already holds — the user ID and when
  the session expires, never the token — and the gate and a test that runs the rendered
  node keep it that way (rule 7 of "What the gate enforces" in the contract). Nothing to
  decide and nothing to retire. What is left for step 1:
  - the Suite needs the same `wording` entry GoCertius has (`whole`, same text);
  - **say it in the release note** of each product's next version (`N8N_UPGRADE` span):
    "Login Session" works, and what it returns. It reaches users with the Suite's 2.1.2
    and with GoCertius's next version — there is no release just for it;
  - when you test it, use a credential that works for "Get Profile". The first live check
    of the fix failed on a workflow whose credential had a key the API refuses — the same
    401, from the sign-in itself, and nothing to do with the operation.
- **Suite, Evidence default** (2026-12-03, #277). The Evidence resource preselected
  `large_evidence_upload_complete` in 2.0.0 and `large_evidence_upload_cancel` from 2.1.0,
  because the default was the first option alphabetically and n8n does not store a
  parameter left at its default. Decided with Hugo and recorded in the `defaults` of
  `templates/n8n-adapter/retired-operations/ead-enterprise-suite.json`: node version 1
  preselects what 2.0.0 did; from version 2, "Create Evidence". There is nothing to do in
  step 1 for it — but **say it in the Suite's release note** (`N8N_UPGRADE` span): a node
  saved on 2.1.0 or 2.1.1 with Evidence and the operation left as preselected goes back
  to "Complete Large Evidence Upload". `/prep-mcp` now refuses any build that moves a
  released default; see "Node versions" in the contract.

## What went wrong on GoCertius, so it does not again

| What happened | What to do |
|---|---|
| The mirror's first CI failed at `npm ci`: `lts/*` was Node 26, the local check had used Node 24 | Check on the current LTS (step 3). Fixed at the root (#275) |
| A lockfile written by npm 10, or with `--package-lock-only`, is refused by `npm ci` | `/prep-mcp` enforces npm ≥ 11 and a real install |
| npm "validating": the version looked unpublished for ~8 minutes | Wait (step 8) |
| A new trusted publisher does not allow `npm publish` unless ticked | Step 6 |
| The mirror needs the Docker Hub secrets although it pushes nothing there | Step 2 |
| Dry-runs had been skipping every gate after Layer 1 | Fixed (#274): the rehearsal of step 5 is real |
| EAD Factory, step 1: n8n's current lint failed the node (1 error, `no-hardcoded-secrets`) while the pipeline's gate passed it | Fixed at the root, twice — the table that tripped it is written another way, and the gate now runs n8n's `stable` rules, with a weekly job that says when they have moved on (see "Closed"). **The Docker check of step 3 still sees what the gate cannot (a fresh install on the current LTS): run it on a trial build before the PR of step 1, not only after the bump** |
| EAD Factory, step 7: the command that was to tag the mirror compared two commits with one `git rev-parse --short` (it takes one), stopped there, and the tag was not placed. Seen at once only because no run appeared | After each tag, read it back from the remote (`git ls-remote --tags origin v<version>`) before waiting for a run that may not exist |
| A test fixture that borrowed a product's name started failing when that product got its wording file | A fixture built from made-up tools takes a made-up name: what the pipeline keeps per product applies to whatever is built under that name |

## Do not

- Edit anything in a mirror by hand, or let the mirror get ahead of the MCP repo's folder.
- Tag the mirror before the MCP repo carries the same tag.
- Dispatch `step=n8n` from the MCP repo expecting the node to publish: it is skipped there, and says so.
- Remove an entry from `templates/n8n-adapter/retired-operations/`.
- Run the saved test node with **Delete Case File**, or anything that writes, against production.
