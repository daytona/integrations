const assert = require('node:assert/strict')
const test = require('node:test')

// Contract with the real Daytona SDK the package resolves (no network): every v2 member
// the plugin calls exists, and the v2 errors it handles match the root error classes
// the plugin catches. The unit tests' fakes (fakes.cjs) are type-checked against the
// same declarations by `npm run typecheck`.
const root = require('@daytona/sdk')
const v2 = require('@daytona/sdk/v2')

function members(prototype) {
  const names = new Set()
  for (let p = prototype; p && p !== Object.prototype; p = Object.getPrototypeOf(p)) {
    for (const name of Object.getOwnPropertyNames(p)) names.add(name)
  }
  return names
}

function assertMembers(label, prototype, expected) {
  const have = members(prototype)
  const missing = expected.filter((name) => !have.has(name))
  assert.deepEqual(missing, [], `${label} lacks ${missing.join(', ')}`)
}

test('the root client exposes the v2 namespace', () => {
  const client = new root.Daytona({ apiKey: 'contract-test-key' })
  assertMembers('Daytona (v2)', Object.getPrototypeOf(client.v2), ['create', 'createFromSnapshot', 'get', 'search'])
})

test('the v2 sandbox handle has every member the plugin uses', () => {
  assertMembers('Sandbox', v2.Sandbox.prototype, [
    'id',
    'state',
    'error',
    'lifecyclePolicy',
    'sshGatewayHost',
    'sshGatewayPort',
    'fs',
    'process',
    'ports',
    'exec',
    'refreshData',
    'start',
    'resume',
    'wait',
    'delete',
    'updateLifecyclePolicy',
    'createAccessToken',
  ])
  assertMembers('FileSystemService', v2.FileSystemService.prototype, [
    'readBytes',
    'writeBytes',
    'list',
    'mkdir',
    'remove',
    'glob',
    'grep',
  ])
  assertMembers('ProcessService', v2.ProcessService.prototype, ['start'])
  assertMembers('ProcessHandle', v2.ProcessHandle.prototype, ['wait', 'logs'])
  assertMembers('PortsService', v2.PortsService.prototype, ['expose', 'signedPreviewLink', 'isInUse'])
})

test('v2 errors match the root error classes the plugin catches', () => {
  const cases = [
    [new v2.NotFoundError('x'), root.DaytonaNotFoundError],
    [new v2.ImageNotFoundError('x'), root.DaytonaNotFoundError],
    [new v2.SnapshotNotFoundError('x'), root.DaytonaNotFoundError],
    [new v2.FileNotFoundError('x'), root.DaytonaNotFoundError],
    [new v2.BadRequestError('x'), root.DaytonaBadRequestError],
    [new v2.ConflictError('x'), root.DaytonaConflictError],
    [new v2.SandboxNotRunningError('x'), root.DaytonaConflictError],
    [new v2.SandboxTerminalStateError('x', { operation: 'create', sandboxId: 'sbx_1' }), root.DaytonaConflictError],
    [new v2.SandboxCreateConnectionError('key', 'reset'), root.DaytonaConnectionError],
    [new v2.SandboxCreateRequestTimeoutError('key'), root.DaytonaTimeoutError],
    [new v2.InternalServerError('x'), root.DaytonaInternalServerError],
    [new v2.ServiceUnavailableError('x'), root.DaytonaServiceUnavailableError],
  ]
  for (const [error, rootClass] of cases) {
    assert.ok(error instanceof rootClass, `${error.constructor.name} is not a ${rootClass.name}`)
  }
  assert.ok(!(new v2.ConflictError('x') instanceof root.DaytonaNotFoundError))
})
