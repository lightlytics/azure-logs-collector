const VNet = require('../mocks/VNET.json')
const NSG = require('../mocks/NSG.json')
const TcpHandshake = require('../mocks/tcp-handshake.json')
const UdpVNet = require('../mocks/udp-vnet.json')
const { ParseFlows } = require('./flows')
const { flowLogsBatchProto } = require('./models/protobuf/proto')
const { processBlob, sendNewRecords, postRecords } = require('./newRecords')
const {
  ProgressStore,
  BlobBusyError,
  progressBlobNameOf,
} = require('./progressStore')
const { cleanupProgress } = require('./progressCleanup')

const BLOB =
  'resourceId=/SUBSCRIPTIONS/S/y=2026/m=12/d=16/h=12/m=00/macAddress=00224871C205/PT1H.json'

const vnetRecord = i => ({
  ...VNet.records[0],
  time: `2026-12-16T12:${String(i).padStart(2, '0')}:00.0000000Z`,
})

const restError = statusCode =>
  Object.assign(new Error(`status ${statusCode}`), { statusCode })

let blobsCreated = 0

// A flow-log PT1H.json: Azure only appends records during its hour.
class FakeFlowLogBlob {
  constructor() {
    this.createdOn = new Date(Date.UTC(2026, 11, 16, 12, 0, ++blobsCreated))
    this.records = []
  }

  append(...records) {
    this.records.push(...records)
    return this
  }

  // what the blob trigger hands the function: the whole blob at that moment
  get content() {
    return Buffer.from(JSON.stringify({ records: this.records }))
  }

  get createdOnIso() {
    return this.createdOn.toISOString()
  }
}

// In-memory blob container with the lease and condition semantics of
// @azure/storage-blob that the progress store relies on.
class FakeContainer {
  constructor() {
    this.blobs = new Map()
    this.created = 0
    this.leases = 0
    this.renews = 0
    this.beforeUpload = null
  }

  async createIfNotExists() {
    this.created += 1
  }

  async exists() {
    return true
  }

  _leased(blob) {
    return Boolean(blob?.lease && blob.lease.until > Date.now())
  }

  getBlockBlobClient(name) {
    const container = this
    return {
      name,
      async exists() {
        return container.blobs.has(name)
      },
      async upload(body, length, { conditions = {} } = {}) {
        if (container.beforeUpload) await container.beforeUpload(name, body)
        const current = container.blobs.get(name)
        if (conditions.ifNoneMatch === '*' && current) throw restError(409)
        if (
          container._leased(current) &&
          current.lease.id !== conditions.leaseId
        ) {
          throw restError(412)
        }
        if (conditions.leaseId && current?.lease?.id !== conditions.leaseId) {
          throw restError(412)
        }
        container.blobs.set(name, {
          body: Buffer.from(body),
          lease: current?.lease,
          lastModified: new Date(),
        })
        expect(Buffer.byteLength(body)).toBe(length)
      },
      async downloadToBuffer() {
        const current = container.blobs.get(name)
        if (!current) throw restError(404)
        return Buffer.from(current.body)
      },
      getBlobLeaseClient() {
        const lease = {
          leaseId: undefined,
          async acquireLease(seconds) {
            const current = container.blobs.get(name)
            if (!current) throw restError(404)
            if (container._leased(current)) throw restError(409)
            lease.leaseId = `lease-${++container.leases}`
            current.lease = {
              id: lease.leaseId,
              until: Date.now() + seconds * 1000,
            }
          },
          async renewLease() {
            container.renews += 1
          },
          async releaseLease() {
            const current = container.blobs.get(name)
            if (current?.lease?.id === lease.leaseId) current.lease = null
          },
        }
        return lease
      },
    }
  }

  async deleteBlob(name) {
    const current = this.blobs.get(name)
    if (!current) throw restError(404)
    if (this._leased(current)) throw restError(412)
    this.blobs.delete(name)
  }

  async *listBlobsByHierarchy(delimiter) {
    const prefixes = new Set()
    for (const name of this.blobs.keys()) {
      const i = name.indexOf(delimiter)
      if (i < 0) yield { kind: 'blob', name }
      else prefixes.add(name.slice(0, i + 1))
    }
    for (const name of prefixes) yield { kind: 'prefix', name }
  }

  async *listBlobsFlat({ prefix }) {
    for (const [name, blob] of this.blobs) {
      if (name.startsWith(prefix)) {
        yield { name, properties: { lastModified: blob.lastModified } }
      }
    }
  }

  progress(flowLog) {
    const blob = this.blobs.get(progressBlobNameOf(BLOB, flowLog.createdOnIso))
    return (
      blob && {
        ...JSON.parse(blob.body.toString()),
        leased: this._leased(blob),
      }
    )
  }
}

const setup = (storeOptions = {}) => {
  const blob = new FakeFlowLogBlob()
  const container = new FakeContainer()
  const store = new ProgressStore(container, {
    maxWaitMs: 300,
    pollMs: 5,
    ...storeOptions,
  })
  const sent = []
  const send = jest.fn(async records => {
    sent.push(...records)
  })
  const run = (overrides = {}) =>
    sendNewRecords({
      blob: blob.content,
      blobCreatedOn: blob.createdOn,
      blobName: BLOB,
      progressStore: store,
      send,
      ...overrides,
    })
  return { blob, container, store, sent, send, run }
}

test('first invocation sends every record already in the blob', async () => {
  const { blob, sent, run, container } = setup()
  const records = [1, 2, 3, 4, 5].map(vnetRecord)
  blob.append(...records)

  await expect(run()).resolves.toBe(5)

  expect(sent).toEqual(records)
  expect(container.progress(blob)).toEqual({ count: 5, leased: false })
})

test('a blob of an hour that ended before readFrom is skipped and keeps no position', async () => {
  const { blob, send, run, container } = setup()
  blob.append(...[1, 2, 3].map(vnetRecord))

  await expect(run({ readFrom: '2026-12-16T13:00:00Z' })).resolves.toBe(0)

  expect(send).not.toHaveBeenCalled()
  expect(container.progress(blob)).toBeUndefined()
})

test('a blob already being read is read on after readFrom moves past its hour', async () => {
  const { blob, sent, run } = setup()
  blob.append(...[1, 2, 3].map(vnetRecord))
  await run()
  const late = [4, 5].map(vnetRecord)
  blob.append(...late)
  sent.length = 0

  await expect(run({ readFrom: '2026-12-16T13:05:00Z' })).resolves.toBe(2)

  expect(sent).toEqual(late)
})

test('a readFrom with an offset is the same instant in UTC', async () => {
  const { blob, run } = setup()
  blob.append(...[1, 2, 3].map(vnetRecord))

  await expect(run({ readFrom: '2026-12-16T15:00:00+02:00' })).resolves.toBe(0)
  await expect(run({ readFrom: '2026-12-16T14:59:59+02:00' })).resolves.toBe(3)
})

test.each([
  ['the hour readFrom falls in', BLOB, '2026-12-16T12:30:00Z'],
  ['a blob outside an hour folder', 'insights-logs/other/PT1H.json', '2030-01-01T00:00:00Z'],
  ['an unreadable readFrom', BLOB, 'soon'],
  ['no readFrom', BLOB, ''],
])('%s is sent whole', async (_, blobName, readFrom) => {
  const { blob, sent, run } = setup()
  const records = [1, 2, 3].map(vnetRecord)
  blob.append(...records)

  await expect(run({ blobName, readFrom })).resolves.toBe(3)

  expect(sent).toEqual(records)
})

test('next invocation sends only the records appended since', async () => {
  const { blob, sent, run, container } = setup()
  blob.append(...[1, 2, 3].map(vnetRecord))
  await run()
  sent.length = 0

  blob.append(vnetRecord(4), vnetRecord(5))
  await expect(run()).resolves.toBe(2)

  expect(sent).toEqual([vnetRecord(4), vnetRecord(5)])
  expect(container.progress(blob).count).toBe(5)
})

test('a blob with no new record sends nothing and frees the lease', async () => {
  const { blob, send, run, container } = setup()
  blob.append(vnetRecord(1))
  await run()
  send.mockClear()

  await expect(run()).resolves.toBe(0)

  expect(send).not.toHaveBeenCalled()
  expect(container.progress(blob)).toMatchObject({ count: 1, leased: false })
})

test('an empty blob sends nothing', async () => {
  const { send, run } = setup()
  await expect(run()).resolves.toBe(0)
  expect(send).not.toHaveBeenCalled()
})

test('POST failure keeps the saved position and frees the lease', async () => {
  const { blob, sent, send, run, container } = setup()
  blob.append(vnetRecord(1))
  await run()
  blob.append(vnetRecord(2), vnetRecord(3))
  send.mockRejectedValueOnce(new Error('api down'))

  await expect(run()).rejects.toThrow('api down')
  expect(container.progress(blob)).toMatchObject({ count: 1, leased: false })

  sent.length = 0
  await expect(run()).resolves.toBe(2)
  expect(sent).toEqual([vnetRecord(2), vnetRecord(3)])
})

test('concurrent invocations for the same blob never send a record twice', async () => {
  const { blob, sent, run, send } = setup()
  blob.append(...[1, 2, 3].map(vnetRecord))
  send.mockImplementation(async records => {
    await new Promise(r => setTimeout(r, 20))
    sent.push(...records)
  })

  const results = await Promise.all([run(), run(), run()])

  expect(results.sort()).toEqual([0, 0, 3])
  expect(sent).toEqual([1, 2, 3].map(vnetRecord))
})

test('an older trigger arriving after a newer one sends nothing and keeps the count', async () => {
  const { blob, sent, run, container } = setup()
  blob.append(vnetRecord(1))
  const older = blob.content
  blob.append(vnetRecord(2), vnetRecord(3))
  await run()
  sent.length = 0

  await expect(run({ blob: older })).resolves.toBe(0)

  expect(sent).toEqual([])
  expect(container.progress(blob).count).toBe(3)
})

test('recreated blob (new creation time) has its own position', async () => {
  const { blob, sent, run, container } = setup()
  blob.append(...[1, 2, 3].map(vnetRecord))
  await run()
  sent.length = 0

  const recreated = new FakeFlowLogBlob().append(vnetRecord(9))
  await expect(
    run({ blob: recreated.content, blobCreatedOn: recreated.createdOn }),
  ).resolves.toBe(1)

  expect(sent).toEqual([vnetRecord(9)])
  expect(container.progress(recreated).count).toBe(1)
  expect(container.progress(blob).count).toBe(3)
})

test('a delayed trigger of the previous generation does not touch the new one', async () => {
  const { blob, sent, run, container } = setup()
  blob.append(vnetRecord(1), vnetRecord(2))
  const oldContent = blob.content
  await run()
  const recreated = new FakeFlowLogBlob().append(vnetRecord(9))
  await run({ blob: recreated.content, blobCreatedOn: recreated.createdOn })
  sent.length = 0

  await expect(run({ blob: oldContent })).resolves.toBe(0)

  expect(sent).toEqual([])
  expect(container.progress(recreated).count).toBe(1)
})

test('without a creation time the blob name alone keys the position', async () => {
  const { blob, sent, run } = setup()
  blob.append(vnetRecord(1))
  await run({ blobCreatedOn: undefined })
  blob.append(vnetRecord(2))
  sent.length = 0

  await expect(run({ blobCreatedOn: undefined })).resolves.toBe(1)
  expect(sent).toEqual([vnetRecord(2)])
})

test('a lease held by a live invocation makes a waiter give up after maxWait', async () => {
  const { blob, run, store, send } = setup()
  blob.append(vnetRecord(1))
  const held = await store.acquire(BLOB, blob.createdOnIso)

  await expect(run()).rejects.toThrow(BlobBusyError)
  expect(send).not.toHaveBeenCalled()
  await store.release(held)
})

test('lease lost mid-send: progress is not overwritten, the records may be sent again', async () => {
  const { blob, run, send, container } = setup()
  blob.append(vnetRecord(1))
  await run()
  blob.append(vnetRecord(2))
  send.mockImplementationOnce(async () => {
    const progress = container.blobs.get(
      progressBlobNameOf(BLOB, blob.createdOnIso),
    )
    progress.lease = { id: 'someone-else', until: Date.now() + 60 * 1000 }
  })
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => {})

  await expect(run()).resolves.toBe(1)

  expect(container.progress(blob).count).toBe(1)
  expect(warn).toHaveBeenCalledWith(
    expect.stringContaining('records 1-1 may be sent again'),
  )
  warn.mockRestore()
})

test('progress write failure is thrown, frees the lease and keeps the saved position', async () => {
  const { blob, run, container } = setup()
  blob.append(vnetRecord(1))
  await run()
  blob.append(vnetRecord(2))
  container.beforeUpload = async (_name, body) => {
    if (body !== '{}') throw restError(503)
  }

  await expect(run()).rejects.toThrow('status 503')

  container.beforeUpload = null
  expect(container.progress(blob)).toMatchObject({ count: 1, leased: false })
})

test('a lease lost before the send fails the invocation without sending', async () => {
  const { blob, run, send, store, container } = setup()
  blob.append(vnetRecord(1))
  const realAcquire = store.acquire.bind(store)
  jest.spyOn(store, 'acquire').mockImplementation(async (...args) => {
    const lease = await realAcquire(...args)
    lease.leaseClient.renewLease = async () => {
      throw restError(409)
    }
    return lease
  })

  await expect(run()).rejects.toThrow('status 409')

  expect(send).not.toHaveBeenCalled()
  expect(container.progress(blob).leased).toBe(false)
})

test('the progress container is created once', async () => {
  const { blob, run, container } = setup()
  blob.append(vnetRecord(1))
  await run()
  await run()
  expect(container.created).toBe(1)
})

test('NSG flow logs are sent the same way', async () => {
  const { blob, sent, run } = setup()
  blob.append(...NSG.records)
  await expect(run()).resolves.toBe(NSG.records.length)
  expect(sent).toEqual(NSG.records)
})

test('the batch posted for the new records equals the old full parse of those records', async () => {
  const { blob, run } = setup()
  const all = [
    ...[1, 2].map(vnetRecord),
    TcpHandshake.records[0],
    UdpVNet.records[0],
  ]
  blob.append(all[0], all[1])
  await run()
  blob.append(all[2], all[3])

  const httpClient = { postFlowLogsBatch: jest.fn(async () => ({ ok: 1 })) }
  await run({
    blob: blob.content,
    send: records => postRecords(httpClient, records),
  })

  // what the old handler built from a blob holding exactly these records
  const expected = ParseFlows({ records: all.slice(2) })
  const expectedProto = require('zlib')
    .gzipSync(
      Buffer.from(
        flowLogsBatchProto.encode(flowLogsBatchProto.create(expected)).finish(),
      ),
    )
    .toString('base64')

  expect(httpClient.postFlowLogsBatch).toHaveBeenCalledTimes(1)
  expect(httpClient.postFlowLogsBatch).toHaveBeenCalledWith(
    expectedProto,
    expected.accountIdString,
    expected.logs.length,
  )
})

test('progress blobs are grouped by the flow-log hour under an opaque name', () => {
  const t = '2026-12-16T12:00:01.000Z'
  expect(progressBlobNameOf(BLOB, t)).toMatch(
    /^h=2026-12-16T12\/[0-9a-f]{64}\.json$/,
  )
  expect(progressBlobNameOf(BLOB, t)).not.toBe(
    progressBlobNameOf(BLOB, '2026-12-16T12:30:00.000Z'),
  )
  expect(progressBlobNameOf('some/other/path.json', t)).toMatch(
    /^unknown\/[0-9a-f]{64}\.json$/,
  )
  expect(
    progressBlobNameOf('../../insights-logs-x/a/y=2026/m=12/d=16/h=12/x', t),
  ).toMatch(/^h=2026-12-16T12\/[0-9a-f]{64}\.json$/)
})

test('an unusable saved progress is treated as none and rewritten', async () => {
  for (const body of ['null', '{"count":-3}', '{"count":1.5}', '[]']) {
    const { blob, sent, run, container } = setup()
    blob.append(vnetRecord(1), vnetRecord(2))
    container.blobs.set(progressBlobNameOf(BLOB, blob.createdOnIso), {
      body: Buffer.from(body),
      lastModified: new Date(),
    })

    await expect(run()).resolves.toBe(2)
    expect(sent).toEqual([vnetRecord(1), vnetRecord(2)])
    expect(container.progress(blob).count).toBe(2)
  }
})

test('the lease is renewed right before a send', async () => {
  const { blob, run, container, send } = setup()
  blob.append(vnetRecord(1))
  send.mockImplementation(async () => {
    expect(container.renews).toBe(1)
  })
  await run()
  expect(send).toHaveBeenCalledTimes(1)
})

test('the renew timer is cleared on every path', async () => {
  const set = jest.spyOn(global, 'setInterval')
  const clear = jest.spyOn(global, 'clearInterval')
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => {})
  const { blob, run, send, container } = setup()
  blob.append(vnetRecord(1))
  await run() // sent and saved
  await run() // nothing new
  blob.append(vnetRecord(2))
  send.mockRejectedValueOnce(new Error('api down'))
  await expect(run()).rejects.toThrow('api down') // send failure
  container.beforeUpload = async (_name, body) => {
    if (body !== '{}') throw restError(503)
  }
  await expect(run()).rejects.toThrow('status 503') // progress write failure

  const created = set.mock.results.map(r => r.value)
  const cleared = clear.mock.calls.map(c => c[0])
  expect(created).toHaveLength(4)
  expect(cleared).toEqual(expect.arrayContaining(created))
  set.mockRestore()
  clear.mockRestore()
  warn.mockRestore()
})

test('a progress blob created and leased by a concurrent invocation (412) is waited for', async () => {
  const { blob, sent, run, container } = setup()
  blob.append(vnetRecord(1))
  let first = true
  container.beforeUpload = async (name, body) => {
    if (body === '{}' && first) {
      first = false
      container.blobs.set(name, {
        body: Buffer.from('{}'),
        lease: { id: 'other', until: Date.now() + 30 },
        lastModified: new Date(),
      })
      throw restError(412)
    }
  }

  await expect(run()).resolves.toBe(1)
  expect(sent).toEqual([vnetRecord(1)])
})

describe('processBlob', () => {
  test('rethrows so the trigger retries', async () => {
    const { blob, send, store } = setup()
    blob.append(vnetRecord(1))
    send.mockRejectedValueOnce(new Error('api down'))
    const error = jest.spyOn(console, 'error').mockImplementation(() => {})

    await expect(
      processBlob({
        blob: blob.content,
        blobCreatedOn: blob.createdOn,
        blobName: BLOB,
        progressStore: store,
        send,
      }),
    ).rejects.toThrow('api down')
    expect(error).toHaveBeenCalledWith(expect.stringContaining('will retry'))
    error.mockRestore()
  })
})

describe('cleanupProgress', () => {
  const now = Date.UTC(2026, 11, 16, 18, 7)
  const put = (container, name, lastModified = new Date(now)) =>
    container.blobs.set(name, { body: Buffer.from('{}'), lastModified })
  const warn = () => jest.spyOn(console, 'warn').mockImplementation(() => {})

  test('deletes hours that ended more than 3 hours ago, keeps the rest', async () => {
    const container = new FakeContainer()
    put(container, 'h=2026-12-16T13/a/PT1H.json.json')
    put(container, 'h=2026-12-16T14/b/PT1H.json.json')
    put(container, 'h=2026-12-16T14/c/PT1H.json.json')
    put(container, 'h=2026-12-16T15/d/PT1H.json.json')

    await expect(cleanupProgress(container, now)).resolves.toBe(3)

    expect([...container.blobs.keys()]).toEqual([
      'h=2026-12-16T15/d/PT1H.json.json',
    ])
  })

  test('blobs outside an hour folder are left alone', async () => {
    const container = new FakeContainer()
    put(container, 'stray.json', new Date(0))

    await expect(cleanupProgress(container, now)).resolves.toBe(0)
    expect(container.blobs.size).toBe(1)
  })

  test('unknown-hour blobs go by last modified time', async () => {
    const container = new FakeContainer()
    put(container, 'unknown/old.json', new Date(now - 5 * 3600 * 1000))
    put(container, 'unknown/new.json', new Date(now - 3600 * 1000))

    await expect(cleanupProgress(container, now)).resolves.toBe(1)

    expect([...container.blobs.keys()]).toEqual(['unknown/new.json'])
  })

  test('a progress blob still leased is left for the next run', async () => {
    const container = new FakeContainer()
    put(container, 'h=2026-12-16T10/a/PT1H.json.json')
    container.blobs.get('h=2026-12-16T10/a/PT1H.json.json').lease = {
      id: 'x',
      until: Date.now() + 60 * 1000,
    }
    const w = warn()

    await expect(cleanupProgress(container, now)).resolves.toBe(0)

    expect(container.blobs.size).toBe(1)
    w.mockRestore()
  })
})
