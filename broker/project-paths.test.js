import assert from 'node:assert/strict'
import { test } from 'node:test'
import { canInferAgentProject } from './project-paths.js'

test('ambient DSH cwd never implicitly becomes an agent project', () => {
  assert.equal(canInferAgentProject(undefined, false, false), false)
  assert.equal(canInferAgentProject('', false, false), false)
  assert.equal(canInferAgentProject(undefined, true, false), false)
})

test('session workspace can name a project without a configured source root', () => {
  assert.equal(canInferAgentProject('/projects/my-app', false, false), true)
})

test('configured source root requires an actual verified source project', () => {
  assert.equal(canInferAgentProject('/app/whim-dsh', true, false), false)
  assert.equal(canInferAgentProject('/projects/my-app', true, true), true)
  assert.equal(canInferAgentProject(undefined, true, true), true)
})
