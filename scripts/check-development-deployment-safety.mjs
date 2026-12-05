import { execFileSync } from 'node:child_process'
import { readFileSync, readdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join, resolve } from 'node:path'

export const DEVELOPMENT_BRANCH = 'verify/migration-diagnostic'

const scriptDirectory = dirname(fileURLToPath(import.meta.url))
const repositoryRoot = resolve(scriptDirectory, '..')
const workflowDirectory = join(repositoryRoot, '.github', 'workflows')
const forbiddenEnvironmentNames = [
  'DATABASE_URL',
  'PGPASSWORD',
  'RENDER_API_KEY',
  'RENDER_DEPLOY_HOOK',
  'RENDER_SERVICE_ID',
]

function containsMainPushTarget(refspec) {
  const [source, destination] = refspec.split(':')
  if (destination === undefined) return /^(?:\+)?(?:main|refs\/heads\/main)$/.test(source)
  return /^(?:\+)?(?:main|refs\/heads\/main)$/.test(destination) || destination.includes('*')
}

function containsDeploymentCommand(value) {
  return /render\s+(?:deploy|publish)|RENDER_DEPLOY_HOOK|deployHook|actions\/deploy-pages|render\.com\/.*(?:deploy|hook)/i.test(value)
}

export function evaluateRepositorySafety({
  branch,
  upstream,
  pushDefault,
  pushRemote,
  remotePushDefault,
  pushRefspecs = [],
  workflows,
  packageScripts = {},
  auxiliaryScripts = [],
  testDatabaseSource = '',
  environmentNames = [],
}) {
  const failures = []
  const workflowEntries = Object.entries(workflows)
  const pagesWorkflows = workflowEntries.filter(([, content]) => /actions\/deploy-pages|upload-pages-artifact/.test(content))
  const deployWorkflow = workflows['deploy.yml'] ?? ''

  if (branch !== DEVELOPMENT_BRANCH) {
    failures.push(`Current branch must be ${DEVELOPMENT_BRANCH}; refusing safety preflight on another branch.`)
  }
  if (upstream !== `origin/${DEVELOPMENT_BRANCH}`) {
    failures.push(`Configured upstream must be origin/${DEVELOPMENT_BRANCH}.`)
  }
  if (pushRemote && pushRemote !== 'origin') failures.push('The branch push remote must be origin.')
  if (remotePushDefault && remotePushDefault !== 'origin') failures.push('The default push remote must be origin.')
  if (pushDefault === 'matching') failures.push('push.default=matching may push main; configure a branch-scoped push mode.')
  if (pushRefspecs.some(containsMainPushTarget)) failures.push('A configured push refspec targets main.')

  if (pagesWorkflows.length !== 1 || pagesWorkflows[0]?.[0] !== 'deploy.yml') {
    failures.push('Only .github/workflows/deploy.yml may publish a GitHub Pages artifact.')
  }
  if (!/push:\s*\n\s*branches:\s*\[main\]/m.test(deployWorkflow)) {
    failures.push('GitHub Pages deployment must be restricted to pushes on main.')
  }
  if (/workflow_dispatch:|pull_request:|workflow_call:/.test(deployWorkflow)) {
    failures.push('GitHub Pages deployment must not have manual or non-main workflow triggers.')
  }

  for (const [name, content] of workflowEntries) {
    if (name !== 'deploy.yml' && containsDeploymentCommand(content)) {
      failures.push(`${name} contains a deployment, Pages, Render, or migration command.`)
    }
    if (name !== 'deploy.yml' && /\$\{\{\s*secrets\./.test(content)) {
      failures.push(`${name} accesses a configured secret; development workflows must use synthetic or disposable resources only.`)
    }
    if (name !== 'deploy.yml' && /\b(?:npm run|npx)\s+db:migrate(?::source)?\b/.test(content)) {
      failures.push(`${name} invokes a database migration command.`)
    }
    if (/(?:^|[^A-Z0-9_])DATABASE_URL(?:[^A-Z0-9_]|$)/.test(content)) {
      failures.push(`${name} references the application database URL instead of an isolated test database.`)
    }
    if (name === 'desktop-encryption-proof.yml'
      && !/branches:\s*\n\s*-\s*verify\/migration-diagnostic/m.test(content)) {
      failures.push('The isolated desktop proof workflow must only run on the development branch.')
    }
    if (name !== 'deploy.yml' && !/permissions:\s*\n\s*contents:\s*read/m.test(content)) {
      failures.push(`${name} must have read-only repository permissions.`)
    }
    if (name === 'postgres-storage-tests.yml') {
      if (!/image:\s*postgres:18-alpine/.test(content)
        || !/LEDGEROPS_TEST_DATABASE_URL:/.test(content)
        || !/LEDGEROPS_REQUIRE_POSTGRES:\s*"true"/.test(content)) {
        failures.push('PostgreSQL CI must require a disposable PostgreSQL 18 test database.')
      }
      if (!/server\/postgresRequired\.check\.ts/.test(content)
        || !/scripts\/assert-postgres-vitest-report\.mjs/.test(content)) {
        failures.push('PostgreSQL CI must validate the test URL and reject skipped required tests.')
      }
    }
  }

  const scriptText = [
    ...Object.entries(packageScripts).map(([name, value]) => `${name} ${value}`),
    ...auxiliaryScripts,
  ].join('\n')
  if (containsDeploymentCommand(scriptText)) {
    failures.push('Package or repository scripts contain a production deployment, hook, Pages, or migration invocation.')
  }
  if (!/localhost/.test(testDatabaseSource)
    || !/LOOPBACK_HOSTS/.test(testDatabaseSource)
    || !/SCHEMA_PATTERN/.test(testDatabaseSource)
    || !/randomBytes/.test(testDatabaseSource)
    || !/same as the configured application database/.test(testDatabaseSource)) {
    failures.push('PostgreSQL test helpers lack loopback, unique-schema, or application-database collision safeguards.')
  }

  const presentForbiddenNames = environmentNames.filter((name) => (
    forbiddenEnvironmentNames.includes(name)
    || (/DATABASE|POSTGRES|PGPASSWORD|RENDER|PRODUCTION_DB/i.test(name) && !name.startsWith('LEDGEROPS_TEST_'))
  ))
  if (presentForbiddenNames.length > 0) {
    failures.push('Sensitive production/service environment variables are present; unset them before running the preflight.')
  }

  return failures
}

function readWorkflowFiles() {
  return Object.fromEntries(readdirSync(workflowDirectory)
    .filter((name) => name.endsWith('.yml') || name.endsWith('.yaml'))
    .map((name) => [name, readFileSync(join(workflowDirectory, name), 'utf8')]))
}

function gitConfig(key) {
  try {
    return execFileSync('git', ['config', '--get', key], { cwd: repositoryRoot, encoding: 'utf8' }).trim()
  } catch {
    return ''
  }
}

function gitConfigValues(pattern) {
  try {
    return execFileSync('git', ['config', '--get-regexp', pattern], {
      cwd: repositoryRoot,
      encoding: 'utf8',
    }).split(/\r?\n/).filter(Boolean).map((line) => line.slice(line.indexOf(' ') + 1))
  } catch {
    return []
  }
}

function currentBranch() {
  return execFileSync('git', ['branch', '--show-current'], { cwd: repositoryRoot, encoding: 'utf8' }).trim()
}

function currentUpstream() {
  try {
    return execFileSync('git', ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'], {
      cwd: repositoryRoot,
      encoding: 'utf8',
    }).trim()
  } catch {
    return ''
  }
}

function run() {
  const packageJson = JSON.parse(readFileSync(join(repositoryRoot, 'package.json'), 'utf8'))
  const scriptNames = readdirSync(scriptDirectory)
    .filter((name) => name.endsWith('.mjs') && !name.endsWith('.test.mjs') && name !== 'check-development-deployment-safety.mjs')
  const failures = evaluateRepositorySafety({
    branch: currentBranch(),
    upstream: currentUpstream(),
    pushDefault: gitConfig('push.default'),
    pushRemote: gitConfig(`branch.${DEVELOPMENT_BRANCH}.pushRemote`),
    remotePushDefault: gitConfig('remote.pushDefault'),
    pushRefspecs: gitConfigValues('^remote\\..*\\.push$'),
    workflows: readWorkflowFiles(),
    packageScripts: packageJson.scripts ?? {},
    auxiliaryScripts: scriptNames.map((name) => readFileSync(join(scriptDirectory, name), 'utf8')),
    testDatabaseSource: readFileSync(join(repositoryRoot, 'server', 'testDatabase.ts'), 'utf8'),
    environmentNames: Object.keys(process.env),
  })

  if (failures.length > 0) {
    console.error('Development/deployment safety preflight failed:')
    for (const failure of failures) console.error(`- ${failure}`)
    process.exitCode = 1
    return
  }

  console.log(`Repository safety checks passed for ${DEVELOPMENT_BRANCH}.`)
  console.log('Checks cover tracked workflows, scripts, branch/push configuration, and disposable PostgreSQL safeguards.')
  console.log('External Render settings are not queried or verified by this command.')
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) run()
