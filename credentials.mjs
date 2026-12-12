// Darwin's public workflow, step "Credentials from Darwin": exchanges this job's GitHub
// OIDC token for the job's credentials (packages/cloud/src/actions/exchange.ts)
// and hands them to later steps as masked step outputs. Dependency-free: it runs
// before anything is installed.
//
//   node credentials.mjs <prepare|run|publish>
//   env: DARWIN_API, DARWIN_JOB_TIMEOUT_MINUTES (the run job's timeout), ACTIONS_ID_TOKEN_REQUEST_URL,
//        ACTIONS_ID_TOKEN_REQUEST_TOKEN, GITHUB_OUTPUT

import { appendFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const purpose = process.argv[2]
if (!['prepare', 'run', 'publish'].includes(purpose)) fail('usage: credentials.mjs <prepare|run|publish>')

const api = new URL(process.env.DARWIN_API ?? 'https://api.dovellabs.si')
if (api.protocol !== 'https:' && !['localhost', '127.0.0.1'].includes(api.hostname)) fail(`DARWIN_API must be https: ${api}`)
const requestUrl = process.env.ACTIONS_ID_TOKEN_REQUEST_URL
const requestToken = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN
if (!requestUrl || !requestToken) fail('This job cannot request a GitHub OIDC token: the calling workflow must grant `id-token: write`.')

function fail(message) {
  console.log(`::error title=Darwin::${message}`)
  process.exit(1)
}

// How long this step may wait, in all, for GitHub's API rate for Darwin's App to come back: the wait spends the
// repository's Actions minutes, so the publish job waits at most 10 minutes and the others 3, and only for a reset
// Darwin's answer names inside that window. Past it the step fails at once, saying until when (the run's outcome says
// the same).
const RATE_WAIT_MS = { publish: 10 * 60_000, run: 3 * 60_000, prepare: 3 * 60_000 }[purpose]
let rateWaited = 0

async function attempt(work, what) {
  for (let tries = 1; ; tries += 1) {
    try {
      return await work()
    } catch (error) {
      const retryAt = Date.parse(error.retryAt ?? '')
      if (Number.isFinite(retryAt)) {
        const wait = Math.max(0, retryAt - Date.now()) + 5000
        if (rateWaited + wait > RATE_WAIT_MS) fail(`${what}: ${error.message}`)
        rateWaited += wait
        console.log(`${error.message}: this step waits until then (${Math.ceil(wait / 1000)} s) and asks again.`)
        await new Promise(resolve => setTimeout(resolve, wait))
        tries -= 1
        continue
      }
      if (tries >= 4 || error.permanent) fail(`${what}: ${error.message}`)
      await new Promise(resolve => setTimeout(resolve, tries * 5000))
    }
  }
}

// GitHub's OIDC token for this job, for this API (its origin is the audience). Darwin accepts each
// token once, so every attempt at the exchange asks GitHub for a fresh one.
const freshOidc = () => attempt(async () => {
  const url = new URL(requestUrl)
  url.searchParams.set('audience', api.origin)
  const response = await fetch(url, { headers: { authorization: `bearer ${requestToken}`, accept: 'application/json' }, signal: AbortSignal.timeout(15_000) })
  if (!response.ok) throw Object.assign(new Error(`GitHub answered ${response.status}`), { permanent: response.status < 500 })
  const body = await response.json()
  if (typeof body.value !== 'string') throw new Error('GitHub returned no token')
  return body.value
}, 'Requesting the job\'s GitHub OIDC token')

const credentials = await attempt(async () => {
  const oidc = await freshOidc()
  const response = await fetch(new URL('/actions/token', api), {
    method: 'POST',
    headers: { authorization: `Bearer ${oidc}`, 'content-type': 'application/json', accept: 'application/json' },
    // The publish job hands the run's dependency quarantine to its publisher (darwin.yml's --quarantine): it says so, and
    // with the quarantine on Darwin gives a publish job that does not say so no GitHub token.
    body: JSON.stringify(purpose === 'publish' ? { purpose, publisherQuarantine: true } : { purpose }),
    signal: AbortSignal.timeout(60_000),
  })
  const body = await response.json().catch(() => ({}))
  if (!response.ok) {
    // A refusal says why (problem details); only outages and rate limits are worth another try.
    // GitHub's API rate for Darwin's App used up: when it comes back (retryAt), which this step waits for when it is near.
    throw Object.assign(new Error(body.detail ?? body.title ?? `Darwin answered ${response.status}`), { permanent: response.status < 500 && response.status !== 429,
      ...(typeof body.retryAt === 'string' ? { retryAt: body.retryAt } : {}) })
  }
  return body
}, 'Darwin did not issue this job\'s credentials')

if (typeof credentials.engine?.url !== 'string' || !/^[0-9a-f]{64}$/u.test(credentials.engine.sha256 ?? '')) fail('Darwin issued no engine for this run.')

// The flow's deadline: Darwin's, within this job's own timeout (an older Darwin names none: the job's).
const jobMinutes = Number(process.env.DARWIN_JOB_TIMEOUT_MINUTES)
const darwinMinutes = credentials.settings.flowMinutes
const flowMinutes = [jobMinutes, darwinMinutes].filter(value => Number.isSafeInteger(value) && value > 0)

function workflowStates(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return ''
  const kept = Object.entries(value).filter(([path, state]) => path.length <= 300 && /^\.github\/workflows\/[^/\r\n]+\.ya?ml$/iu.test(path)
    && typeof state === 'string' && /^[a-z_]{1,40}$/u.test(state))
  return kept.length === 0 ? '' : JSON.stringify(Object.fromEntries(kept))
}

// The engine's own cap on this run's model spend, in a file the flow step reads, never a step input: GitHub prints an
// action's inputs and a step's environment in the job log, which anyone who can read the repository reads, and the cap
// is Darwin's model spend figure (what the workspace has left of its model budget this period, at most the run's limit).
// Absent from an older Darwin, or not a positive number: no file, and the engine keeps its default.
function modelSpendCapFile(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return ''
  const file = join(process.env.RUNNER_TEMP || tmpdir(), 'darwin-max-model-spend-usd')
  writeFileSync(file, `${value}\n`, { mode: 0o600 })
  return file
}

function modelBaseUrl(value) {
  if (typeof value !== 'string' || value.trim() === '') return ''
  try {
    const parsed = new URL(value.trim())
    const loopback = ['localhost', '127.0.0.1'].includes(parsed.hostname)
    if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && loopback)) return ''
    return parsed.toString().replace(/\/+$/u, '')
  } catch {
    return ''
  }
}

const outputs = {
  'run-id': credentials.run.id,
  'run-token': credentials.token,
  'model-key': credentials.model?.apiKey ?? '',
  // Which engine input the key goes to: openrouter-api-key or anthropic-api-key.
  'model-provider': credentials.model?.provider ?? '',
  // Optional proxy base URL (e.g. Darwin's capped Anthropic proxy); empty uses the provider's default URL.
  'model-base-url': modelBaseUrl(credentials.model?.baseUrl),
  // Where the engine's own cap on this run's model spend is (modelSpendCapFile); empty: the engine's default.
  'max-model-spend-usd-file': modelSpendCapFile(credentials.settings.maxModelSpendUsd),
  'github-token': credentials.github?.token ?? '',
  // The login that token publishes as, a GitHub App's `<slug>[bot]` (not secret): at the cap on open pull requests the
  // publisher supersedes its own stale drafts by it, and the prepare job's CI repair scan knows its own claims by it.
  // Empty for the run job, a job given no GitHub token, from an older Darwin, or if it is no app's login.
  'publisher-login': typeof credentials.github?.login === 'string' && /^[a-z0-9][a-z0-9-]{0,99}\[bot\]$/iu.test(credentials.github.login) ? credentials.github.login : '',
  'max-candidates': String(credentials.settings.maxCandidates),
  'open-pr': String(credentials.settings.openPr),
  'ci-gate': String(credentials.settings.ciGate),
  'ci-repair': String(credentials.settings.ciRepair),
  // The prepare job's: whether one of Darwin's open pull requests here has a failed CI verdict, the only ones the CI
  // repair round could repair ('true' or 'false'; anything else, another job, or an older Darwin: 'false'). Without one
  // the job installs no engine and scans nothing.
  'ci-repair-candidates': credentials.settings.ciRepairCandidates === true ? 'true' : 'false',
  // The engine to download (not secret): fetch-engine.mjs checks it against this size and SHA-256.
  'engine-url': credentials.engine.url,
  'engine-sha256': credentials.engine.sha256,
  'engine-size': String(credentials.engine.size),
  'engine-commit': credentials.engine.commit,
  'engine-version': credentials.engine.version,
  // The change registry to match the code against (not secret; absent from an older Darwin, or while
  // Darwin holds none): fetch-change-registry.mjs checks it against this size and SHA-256.
  'change-registry-url': typeof credentials.changeRegistry?.url === 'string' ? credentials.changeRegistry.url : '',
  'change-registry-sha256': /^[0-9a-f]{64}$/u.test(credentials.changeRegistry?.sha256 ?? '') ? credentials.changeRegistry.sha256 : '',
  'change-registry-size': Number.isSafeInteger(credentials.changeRegistry?.size) ? String(credentials.changeRegistry.size) : '',
  // The dependency quarantine file (not secret; null while the quarantine is off, absent from an older Darwin):
  // fetch-quarantine.mjs checks it against this size and SHA-256.
  'quarantine-url': typeof credentials.quarantine?.url === 'string' ? credentials.quarantine.url : '',
  'quarantine-sha256': /^[0-9a-f]{64}$/u.test(credentials.quarantine?.sha256 ?? '') ? credentials.quarantine.sha256 : '',
  'quarantine-size': Number.isSafeInteger(credentials.quarantine?.size) ? String(credentials.quarantine.size) : '',
  // Issued, but Darwin has no file of it to give (it could not write it): why, in one line. The run still fails closed
  // on it (quarantine-url is set): the fetch step says so and fetches nothing.
  'quarantine-unavailable': typeof credentials.quarantine?.unavailable === 'string' && credentials.quarantine.unavailable.trim() !== ''
    ? credentials.quarantine.unavailable.replace(/[\u0000-\u001f\u007f]+/gu, ' ').trim().slice(0, 300) : '',
  // The packages the run looks at first (the flow's `focus`), `<ecosystem>:<name>` comma-separated: those
  // the repository's open API changes name. Empty when none does (or from an older Darwin).
  'focus': Array.isArray(credentials.settings.focus) ? credentials.settings.focus.filter(entry => typeof entry === 'string').join(',') : '',
  // GitHub's state of each workflow, for the flow's `workflow-states` (a workflow GitHub has disabled is neither run with
  // act nor a gate): one line of JSON, path to state, only the entries the engine reads (a one-line path directly under
  // .github/workflows/ ending .yml or .yaml, a plain state word). Empty when Darwin read none, for another job, or from
  // an older Darwin: the flow then takes every workflow to run.
  'workflow-states': workflowStates(credentials.workflowStates),
  // The flow's catch-up: 'true', 'auto' or 'false' (anything else, or an older Darwin: 'false').
  'catch-up': ['true', 'auto', 'false'].includes(credentials.settings.catchUp) ? credentials.settings.catchUp : 'false',
  // Empty when neither says: the flow then keeps its own default.
  'flow-minutes': flowMinutes.length === 0 ? '' : String(Math.min(...flowMinutes)),
  // The publish job's: 'true' when the installation's GitHub rate is at or below Darwin's background reserve, which the
  // publisher's token spends too: it then leaves its CI-verdict sweep to Darwin Cloud's own CI verdicts. Anything else,
  // another job, or an older Darwin: 'false'.
  'github-rate-low': credentials.githubRate?.low === true ? 'true' : 'false',
}
// GITHUB_OUTPUT is read line by line: a value spanning lines would end early and could set other
// outputs (and a secret spanning lines would be masked only in part, its other lines printed by the
// mask command itself). Every value is checked before anything is masked or written, and the step
// fails naming the output, never printing its value (it may be a secret).
for (const [name, value] of Object.entries(outputs)) {
  if (typeof value !== 'string') fail(`Darwin's answer has no usable ${name}; the step outputs were not written.`)
  if (/[\r\n]/u.test(value)) fail(`Darwin's ${name} spans more than one line, which a step output cannot hold; the step outputs were not written.`)
}

// Masked before anything else can print them.
for (const secret of [outputs['run-token'], outputs['model-key'], outputs['github-token']]) {
  if (secret !== '') console.log(`::add-mask::${secret}`)
}

appendFileSync(process.env.GITHUB_OUTPUT, Object.entries(outputs).map(([name, value]) => `${name}=${value}\n`).join(''))
console.log(`Darwin run ${credentials.run.id} on ${credentials.run.repository}: ${purpose} credentials issued${credentials.model ? ', with a model key' : ', without a model key'}`
  + `${purpose === 'prepare' ? (credentials.github ? ', with a GitHub token for the CI repair round' : ', without a GitHub token: no CI repair round this run') : ''}.`)
