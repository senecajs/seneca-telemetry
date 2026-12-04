
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'

import Seneca from 'seneca'
import SenecaMsgTest from 'seneca-msg-test'


import Telemetry from '../src/telemetry'
import TelemetryMessages from './telemetry.messages'


const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))


function makeSeneca(options?: any, log?: string) {
  return Seneca({ legacy: false })
    .test(log)
    .use(Telemetry, options)

    .message('a:1', async function a1(msg: any) {
      await sleep(10)
      return { x: 1 + msg.x }
    })

    .message('b:1', async function b1(this: any, msg: any) {
      const out = await this.post('a:1', { x: msg.x })
      return { x: 2 * out.x }
    })

    .message('c:1', async function c1_0(msg: any) {
      return { x: msg.x }
    })

    .message('c:1', async function c1_1(this: any, msg: any) {
      msg.x += 0.1
      return this.prior(msg)
    })

    .message('d:1', async function d1(msg: any) {
      if (0 === msg.x) throw new Error('BAD')
      return { x: msg.x }
    })
}


function getMsg(seneca: any, pat: string) {
  return seneca.post('sys:telemetry,get:msg', { pat })
}


describe('telemetry', () => {

  test('happy', async () => {
    const seneca = Seneca({ legacy: false }).test().use(Telemetry)
    await seneca.ready()
    assert.equal(seneca.has('sys:telemetry,set:active'), true)
    assert.equal(seneca.has('sys:telemetry,get:msg'), true)
  })


  test('messages', async () => {
    const seneca = Seneca({ legacy: false }).test().use(Telemetry)
    await (SenecaMsgTest(seneca, TelemetryMessages)())
  })


  // The active flag must be a boolean.
  test('set-active-invalid', async () => {
    const seneca = Seneca({ legacy: false }).test('silent').use(Telemetry)
    await seneca.ready()

    await assert.rejects(seneca.post('sys:telemetry,set:active', { active: 'yes' }),
      { code: 'act_invalid_msg' })
    assert.equal(seneca.export('Telemetry/raw')().active, false)
  })


  test('basic', async () => {
    const seneca = Seneca({ legacy: false })
      .test()
      .use(Telemetry)
    await seneca.ready()

    const raw = seneca.export('Telemetry/raw')()
    assert.partialDeepStrictEqual(raw, { active: false, msg: {}, trace: {}, runs: {} })
  })


  // The hooks are appended to the end of the inward and outward pipelines.
  test('hook-placement', async () => {
    const seneca = Seneca({ legacy: false }).test().use(Telemetry)
    await seneca.ready()

    // The Instance type does not declare the pipelines.
    const root: any = seneca.root
    const inward = root.order.inward.tasks().map((t: any) => t.name)
    const outward = root.order.outward.tasks().map((t: any) => t.name)

    assert.deepEqual(inward.slice(-2), ['inward_announce', 'telemetry_inward'])
    assert.equal(outward[0], 'outward_make_error')
    assert.equal(outward[outward.length - 1], 'telemetry_outward')
  })


  test('inactive-by-default', async () => {
    const seneca = makeSeneca()
    await seneca.ready()

    assert.deepEqual(await seneca.post('a:1', { x: 1 }), { x: 2 })

    let out = await getMsg(seneca, 'a:1')
    assert.equal(out.msg, undefined)
    assert.deepEqual(out.aggd, {})
    assert.deepEqual(out.trace, [])

    await seneca.post('sys:telemetry,set:active', { active: true })
    await seneca.post('a:1', { x: 2 })
    out = await getMsg(seneca, 'a:1')
    assert.equal(Object.keys(out.msg).length, 1)
    const c = (Object.values(out.msg)[0] as any).c
    assert.equal(c.length, 1)
    assert.equal(typeof c[0], 'number')

    await seneca.post('sys:telemetry,set:active', { active: false })
    await seneca.post('a:1', { x: 3 })
    out = await getMsg(seneca, 'a:1')
    assert.equal((Object.values(out.msg)[0] as any).c.length, 1)
  })


  test('calls-and-durations', async () => {
    const seneca = makeSeneca({ active: true })
    await seneca.ready()

    await seneca.post('a:1', { x: 1 })
    await seneca.post('a:1', { x: 2 })
    await seneca.post('a:1', { x: 3 })

    const out = await getMsg(seneca, 'a:1')
    assert.equal(out.pat, 'a:1')

    const actids = Object.keys(out.msg)
    assert.equal(actids.length, 1)
    const actid = actids[0]

    const msgm = out.msg[actid]
    assert.equal(msgm.c.length, 3)
    assert.equal(msgm.m.length, 3)
    assert.equal(msgm.d.length, 3)
    msgm.d.forEach((d: number) => assert.ok(d >= 0))

    const aggd = out.aggd[actid]
    assert.deepEqual(Object.keys(aggd).sort(), ['hi', 'lo', 'md', 'mn'])
    assert.ok(aggd.lo <= aggd.md)
    assert.ok(aggd.md <= aggd.hi)

    // One transaction per top level call.
    assert.equal(out.trace.length, 1)
    assert.equal(out.trace[0].length, 3)
    assert.equal(new Set(out.trace[0].map((t: any) => t.tx)).size, 3)
  })


  test('nested-trace', async () => {
    const seneca = makeSeneca({ active: true })
    await seneca.ready()

    assert.deepEqual(await seneca.post('b:1', { x: 1 }), { x: 4 })

    const outb = await getMsg(seneca, 'b:1')
    const outa = await getMsg(seneca, 'a:1')

    // Both calls belong to the same transaction.
    const txb = outb.trace[0][0].tx
    assert.equal(outa.trace[0][0].tx, txb)

    // In and out of b:1 wrap in and out of a:1.
    const steps = outb.trace[0][0].t.map((n: any) => [n.k, n.p, n.e])
    assert.deepEqual(steps, [
      [1, 'b:1', undefined],
      [1, 'a:1', undefined],
      [2, 'a:1', 0],
      [2, 'b:1', 0],
    ])

    // Each trace step carries the duration of its call.
    outb.trace[0][0].t.forEach((n: any) =>
      assert.ok(n.d >= 0))

    // The outer call takes at least as long as the inner one.
    const db = (Object.values(outb.msg)[0] as any).d[0]
    const da = (Object.values(outa.msg)[0] as any).d[0]
    assert.ok(db >= da)
  })


  test('prior', async () => {
    const seneca = makeSeneca({ active: true })
    await seneca.ready()

    assert.deepEqual(await seneca.post('c:1', { x: 1 }), { x: 1.1 })

    const out = await getMsg(seneca, 'c:1')

    // The overriding action and its prior are recorded separately.
    const actids = Object.keys(out.msg)
    assert.equal(actids.length, 2)
    assert.equal(actids.some((a) => a.includes('c1_1')), true)
    assert.equal(actids.some((a) => a.includes('c1_0')), true)

    const steps = out.trace[0][0].t.map((n: any) =>
      [n.k, n.a.includes('c1_1') ? 'c1_1' : 'c1_0'])
    assert.deepEqual(steps, [
      [1, 'c1_1'],
      [1, 'c1_0'],
      [2, 'c1_0'],
      [2, 'c1_1'],
    ])
  })


  test('error', async () => {
    const seneca = makeSeneca({ active: true }, 'silent')
    await seneca.ready()

    await assert.rejects(seneca.post('d:1', { x: 0 }), { message: /BAD/ })
    assert.deepEqual(await seneca.post('d:1', { x: 2 }), { x: 2 })

    const out = await getMsg(seneca, 'd:1')
    const actid = Object.keys(out.msg)[0]
    assert.equal(out.msg[actid].c.length, 2)

    const [failed, passed] = out.trace[0]
    assert.deepEqual(failed.t.map((n: any) => [n.k, n.e]), [[1, undefined], [2, 1]])
    assert.deepEqual(passed.t.map((n: any) => [n.k, n.e]), [[1, undefined], [2, 0]])
  })

})

