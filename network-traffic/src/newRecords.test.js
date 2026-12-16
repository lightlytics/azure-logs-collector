const VNet = require('../mocks/VNET.json')
const NSG = require('../mocks/NSG.json')
const TcpHandshake = require('../mocks/tcp-handshake.json')
const UdpVNet = require('../mocks/udp-vnet.json')
const { ParseFlows } = require('./flows')
const { flowLogsBatchProto } = require('./models/protobuf/proto')
const {
  sendNewRecords,
  postRecords,
  UnexpectedLayoutError,
} = require('./newRecords')
const { ProgressStore, BlobBusyError } = require('./progressStore')

const BLOB =
  'resourceId=/SUBSCRIPTIONS/S/y=2026/m=12/d=16/h=12/m=00/macAddress=00224871C205/PT1H.json'

const vnetRecord = i => ({
  ...VNet.records[0],
  time: `2026-12-16T12:${String(i).padStart(2, '0')}:00.0000000Z`,
})

// A block blob as Azure Network Watcher writes it: opening block, one block
// per record, closing block re-committed after every append.
class FakeFlowLogBlob {
  constructor(blockPrefix = 'gen1') {
    this.blockPrefix = blockPrefix
    this.blocks = [{ name: `${blockPrefix}-open`, data: '{"records":[' }]
    this.records = 0
    this.version = 0
    this.downloads = []
    this._close()
  }

  _close() {
    this.blocks.push({ name: `${this.blockPrefix}-close`, data: ']}' })
    this.version += 1
  }

  append(...records) {
    this.blocks.pop()
    for (const record of records) {
      const data = (this.records ? ',' : '') + JSON.stringify(record)
      this.blocks.push({ name: `${this.blockPrefix}-${this.records}`, data })
      this.records += 1
    }
    this._close()
    return this
  }

  get etag() {
    return `"etag-${this.blockPrefix}-${this.version}"`
  }

  get content() {
    return Buffer.from(this.blocks.map(b => b.data).join(''))
  }

  async getBlockList(type) {
    expect(type).toBe('committed')
    return {
      etag: this.etag,
      committedBlocks: this.blocks.map(b => ({
        name: b.name,
        size: Buffer.byteLength(b.data),
      })),
    }
  }

  async downloadToBuffer(offset, count, options) {
    if (options?.conditions?.ifMatch !== this.etag) {
      throw Object.assign(new Error('ConditionNotMet'), { statusCode: 412 })
    }
    this.downloads.push({ offset, count })
    return this.content.subarray(offset, offset + count)
  }
}

const restError = statusCode =>
  Object.assign(new Error(`status ${statusCode}`), { statusCode })

// In-memory Azure Table with the ETag semantics of @azure/data-tables.
class FakeTable {
  constructor() {
    this.rows = new Map()
    this.version = 0
    this.beforeUpdate = null
  }

  _key(pk, rk) {
    return `${pk}|${rk}`
  }

  _store(entity) {
    this.version += 1
    const etag = `W/"${this.version}"`
    this.rows.set(this._key(entity.partitionKey, entity.rowKey), {
      ...entity,
      etag,
    })
    return { etag }
  }

  async createTable() {}

  async getEntity(pk, rk) {
    const row = this.rows.get(this._key(pk, rk))
    if (!row) throw restError(404)
    return { ...row }
  }

  async createEntity(entity) {
    if (this.rows.has(this._key(entity.partitionKey, entity.rowKey))) {
      throw restError(409)
    }
    return this._store(entity)
  }

  async updateEntity(entity, mode, { etag }) {
    if (this.beforeUpdate) await this.beforeUpdate(entity)
    const current = this.rows.get(this._key(entity.partitionKey, entity.rowKey))
    if (!current) throw restError(404)
    if (current.etag !== etag) throw restError(412)
    return this._store(mode === 'Merge' ? { ...current, ...entity } : entity)
  }

  row(blobName) {
    return this.rows.get(this._key('blob', encodeURIComponent(blobName)))
  }
}

const setup = () => {
  const blob = new FakeFlowLogBlob()
  const table = new FakeTable()
  const store = new ProgressStore(table, {
    leaseMs: 60 * 1000,
    maxWaitMs: 300,
    pollMs: 5,
  })
  const sent = []
  const send = jest.fn(async records => {
    sent.push(...records)
  })
  let n = 0
  const run = (overrides = {}) =>
    sendNewRecords({
      blobName: BLOB,
      blobClient: blob,
      progressStore: store,
      owner: `invocation-${++n}`,
      send,
      ...overrides,
    })
  return { blob, table, store, sent, send, run }
}

test('first invocation sends every record already in the blob', async () => {
  const { blob, sent, run, table } = setup()
  const records = [1, 2, 3, 4, 5].map(vnetRecord)
  blob.append(...records)

  await expect(run()).resolves.toBe(5)

  expect(sent).toEqual(records)
  expect(table.row(BLOB)).toMatchObject({
    blobName: BLOB,
    processedBlocks: 6,
    firstBlock: 'gen1-open',
    blobEtag: blob.etag,
    leaseOwner: '',
  })
})

test('next invocation sends only the blocks appended since, with one ranged read', async () => {
  const { blob, sent, send, run } = setup()
  blob.append(vnetRecord(1), vnetRecord(2))
  await run()

  const newRecords = [3, 4, 5].map(vnetRecord)
  blob.append(...newRecords)
  const before = blob.content.length
  await expect(run()).resolves.toBe(3)

  expect(send).toHaveBeenCalledTimes(2)
  expect(send.mock.calls[1][0]).toEqual(newRecords)
  expect(sent).toHaveLength(5)
  const { offset, count } = blob.downloads[1]
  const sentBytes = blob.blocks
    .slice(0, 3)
    .reduce((sum, b) => sum + Buffer.byteLength(b.data), 0)
  expect(offset).toBe(sentBytes)
  expect(offset + count).toBe(before - 2)
})

test('a blob with only the opening and closing blocks sends nothing', async () => {
  const { send, run, table } = setup()

  await expect(run()).resolves.toBe(0)

  expect(send).not.toHaveBeenCalled()
  expect(table.row(BLOB).leaseOwner).toBe('')
})

test('closing block re-committed with no new record sends nothing', async () => {
  const { blob, send, run } = setup()
  blob.append(vnetRecord(1))
  await run()

  // Azure re-commits the same block list: new ETag, no new record
  blob.blocks.pop()
  blob._close()
  await expect(run()).resolves.toBe(0)

  expect(send).toHaveBeenCalledTimes(1)
  expect(blob.downloads).toHaveLength(1)
})

test('POST failure keeps the saved position and frees the lease', async () => {
  const { blob, table, sent, run } = setup()
  blob.append(vnetRecord(1))
  await run()
  blob.append(vnetRecord(2), vnetRecord(3))

  const failingSend = jest.fn(async () => {
    throw new Error('503 another flowlogs split is running')
  })
  await expect(run({ send: failingSend })).rejects.toThrow('503')

  expect(table.row(BLOB)).toMatchObject({ processedBlocks: 2, leaseOwner: '' })

  // the retry (or the next append's trigger) sends the missed records
  blob.append(vnetRecord(4))
  await expect(run()).resolves.toBe(3)
  expect(sent.map(r => r.time)).toEqual(
    [1, 2, 3, 4].map(i => vnetRecord(i).time),
  )
})

test('concurrent invocations for the same blob never send a record twice', async () => {
  const { blob, sent, send, run } = setup()
  blob.append(vnetRecord(1), vnetRecord(2))

  let releaseFirst
  const firstSendStarted = new Promise(resolve => {
    send.mockImplementationOnce(async records => {
      resolve()
      await new Promise(r => {
        releaseFirst = r
      })
      sent.push(...records)
    })
  })

  const first = run()
  await firstSendStarted
  // a record is appended while the first invocation is still posting
  blob.append(vnetRecord(3))
  const second = run()
  await new Promise(r => setTimeout(r, 30))
  expect(send).toHaveBeenCalledTimes(1)
  releaseFirst()

  await expect(Promise.all([first, second])).resolves.toEqual([2, 1])
  expect(sent.map(r => r.time)).toEqual([1, 2, 3].map(i => vnetRecord(i).time))
})

test('stale table ETag: the losing invocation re-reads and sends only what is still new', async () => {
  const { blob, table, sent, run } = setup()
  blob.append(vnetRecord(1))
  await run()
  blob.append(vnetRecord(2))

  // another invocation sends record 2 between our read and our lease write
  let raced = false
  table.beforeUpdate = async () => {
    if (raced) return
    raced = true
    table.beforeUpdate = null
    await run()
  }
  await expect(run()).resolves.toBe(0)

  expect(sent.map(r => r.time)).toEqual([1, 2].map(i => vnetRecord(i).time))
})

test('a lease held by a live invocation makes a waiter give up after maxWait', async () => {
  const { blob, store, run } = setup()
  blob.append(vnetRecord(1))
  await store.acquire(BLOB, 'someone-else')

  await expect(run()).rejects.toBeInstanceOf(BlobBusyError)
})

test('an expired lease is taken over', async () => {
  const { blob, table, run } = setup()
  blob.append(vnetRecord(1))
  await run()
  blob.append(vnetRecord(2))
  const row = table.row(BLOB)
  table._store({
    ...row,
    leaseOwner: 'crashed',
    leaseUntil: new Date(Date.now() - 1),
  })

  await expect(run()).resolves.toBe(1)
})

test('recreated blob (different first block) is sent from the start', async () => {
  const setupResult = setup()
  const { sent, run } = setupResult
  setupResult.blob.append(vnetRecord(1), vnetRecord(2), vnetRecord(3))
  await run()

  const recreated = new FakeFlowLogBlob('gen2').append(
    vnetRecord(10),
    vnetRecord(11),
    vnetRecord(12),
    vnetRecord(13),
  )
  await expect(run({ blobClient: recreated })).resolves.toBe(4)
  expect(sent).toHaveLength(7)
})

test('truncated blob (fewer blocks than saved) is sent from the start', async () => {
  const { blob, sent, run } = setup()
  blob.append(vnetRecord(1), vnetRecord(2), vnetRecord(3))
  await run()

  const truncated = new FakeFlowLogBlob('gen1').append(vnetRecord(20))
  await expect(run({ blobClient: truncated })).resolves.toBe(1)
  expect(sent[3]).toEqual(vnetRecord(20))
})

test('a blob without the flow-log block layout is reported, not sent', async () => {
  const { send, run, table } = setup()
  const odd = new FakeFlowLogBlob()
  odd.blocks = [{ name: 'only', data: JSON.stringify(VNet) }]

  await expect(run({ blobClient: odd })).rejects.toBeInstanceOf(
    UnexpectedLayoutError,
  )
  expect(send).not.toHaveBeenCalled()
  expect(table.row(BLOB).leaseOwner).toBe('')
})

test('NSG flow logs use the same layout', async () => {
  const { blob, sent, run } = setup()
  blob.append(...NSG.records)

  await expect(run()).resolves.toBe(2)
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
  await run({ send: records => postRecords(httpClient, records) })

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
