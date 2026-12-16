const assert = require('node:assert/strict')
const test = require('node:test')

process.env.DAYTONA_API_KEY = ''

const { patchTool } = require('../.opencode/plugin/daytona/tools/patch.js')

const REPO = '/home/daytona/project'

function fakeSandbox(files, options = {}) {
  const failWrites = options.failWrites ?? []
  return {
    fs: {
      async downloadFile(path) {
        if (!Object.prototype.hasOwnProperty.call(files, path)) {
          throw new Error(`not found: ${path}`)
        }
        return Buffer.from(files[path])
      },
      async uploadFile(buffer, path) {
        if (failWrites.some((value) => path.includes(value))) {
          throw new Error(`permission denied: ${path}`)
        }
        files[path] = buffer.toString('utf8')
      },
      async deleteFile(path) {
        if (!Object.prototype.hasOwnProperty.call(files, path)) {
          throw new Error(`not found: ${path}`)
        }
        delete files[path]
      },
    },
  }
}

function createTool(files, options) {
  return patchTool(
    {
      async getSandbox(sessionId, projectId, worktree) {
        assert.equal(sessionId, 'session-1')
        assert.equal(projectId, 'project-1')
        assert.equal(worktree, '/worktrees/a')
        return fakeSandbox(files, options)
      },
    },
    'project-1',
    '/worktrees/a',
    REPO,
  )
}

function apply(files, patchText, options) {
  return createTool(files, options).execute({ patchText }, { sessionID: 'session-1' })
}

test('replaces the built-in patch as a direct edit-permission tool', () => {
  const tool = createTool({})
  assert.deepEqual(tool.options, { codemode: false, permission: 'edit' })
})

test('adds, updates, and deletes files relative to the project root', async () => {
  const files = {
    [`${REPO}/greet.txt`]: 'hello\nworld\n',
    [`${REPO}/obsolete.txt`]: 'bye\n',
  }

  const result = await apply(
    files,
    [
      '*** Begin Patch',
      '*** Add File: added.txt',
      '+new file',
      '*** Update File: greet.txt',
      '@@',
      '-hello',
      '+goodbye',
      ' world',
      '*** Delete File: obsolete.txt',
      '*** End Patch',
    ].join('\n'),
  )

  assert.equal(
    result,
    [
      'Success. Updated the following files:',
      'A added.txt',
      'M greet.txt',
      'D obsolete.txt',
    ].join('\n'),
  )
  assert.equal(files[`${REPO}/added.txt`], 'new file\n')
  assert.equal(files[`${REPO}/greet.txt`], 'goodbye\nworld\n')
  assert.equal(Object.hasOwn(files, `${REPO}/obsolete.txt`), false)
})

test('moves a file with Move to', async () => {
  const files = { [`${REPO}/old.txt`]: 'old\n' }

  const result = await apply(
    files,
    [
      '*** Begin Patch',
      '*** Update File: old.txt',
      '*** Move to: nested/new.txt',
      '@@',
      '-old',
      '+new',
      '*** End Patch',
    ].join('\n'),
  )

  assert.equal(result, ['Success. Updated the following files:', 'M nested/new.txt'].join('\n'))
  assert.equal(Object.hasOwn(files, `${REPO}/old.txt`), false)
  assert.equal(files[`${REPO}/nested/new.txt`], 'new\n')
})

test('accepts absolute sandbox paths', async () => {
  const files = { [`${REPO}/absolute.txt`]: 'before\n' }

  await apply(
    files,
    [
      '*** Begin Patch',
      '*** Update File: /home/daytona/project/absolute.txt',
      '@@',
      '-before',
      '+after',
      '*** End Patch',
    ].join('\n'),
  )

  assert.equal(files[`${REPO}/absolute.txt`], 'after\n')
})

test('preserves a UTF-8 BOM', async () => {
  const files = { [`${REPO}/bom.txt`]: '\uFEFFhello\n' }

  await apply(
    files,
    [
      '*** Begin Patch',
      '*** Update File: bom.txt',
      '@@',
      '-hello',
      '+goodbye',
      '*** End Patch',
    ].join('\n'),
  )

  assert.equal(files[`${REPO}/bom.txt`], '\uFEFFgoodbye\n')
})

test('rejects invalid patch text', async () => {
  await assert.rejects(apply({}, 'not a patch'), /patch verification failed/)
})

test('rejects an empty patch', async () => {
  await assert.rejects(
    apply({}, '*** Begin Patch\n*** End Patch'),
    /patch rejected: empty patch/,
  )
})

test('rejects updates and deletes of missing files', async () => {
  const update = [
    '*** Begin Patch',
    '*** Update File: missing.txt',
    '@@',
    '-old',
    '+new',
    '*** End Patch',
  ].join('\n')
  await assert.rejects(apply({}, update), /Failed to read file to update .*missing\.txt/)

  const remove = ['*** Begin Patch', '*** Delete File: missing.txt', '*** End Patch'].join('\n')
  await assert.rejects(apply({}, remove), /Failed to delete missing\.txt/)
})

test('reports files completed before a later write fails', async () => {
  const files = {}

  await assert.rejects(
    apply(
      files,
      [
        '*** Begin Patch',
        '*** Add File: ok.txt',
        '+ok',
        '*** Add File: readonly/fail.txt',
        '+no',
        '*** End Patch',
      ].join('\n'),
      { failWrites: ['readonly/'] },
    ),
    /Failed to write readonly\/fail\.txt: .*Completed before failure: ok\.txt/,
  )
  assert.equal(files[`${REPO}/ok.txt`], 'ok\n')
  assert.equal(Object.hasOwn(files, `${REPO}/readonly/fail.txt`), false)
})
