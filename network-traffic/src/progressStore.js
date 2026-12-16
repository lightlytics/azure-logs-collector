const DEFAULT_PARTITION_KEY = 'blob'

class BlobBusyError extends Error {}

class ProgressStoreUnavailableError extends Error {}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

const partitionKeyOf = blobName => {
  const day = blobName.match(/\/y=(\d{4})\/m=(\d{2})\/d=(\d{2})\//)
  return day ? `${day[1]}-${day[2]}-${day[3]}` : DEFAULT_PARTITION_KEY
}

const rowKeyOf = blobName => Buffer.from(blobName).toString('base64url')

// One table row per flow-log blob: how many of its blocks were already sent,
// plus a short lease so two invocations for the same blob never send the
// same blocks. Every write is ETag-conditional.
class ProgressStore {
  constructor(
    tableClient,
    { leaseMs = 120 * 1000, maxWaitMs = 90 * 1000, pollMs = 1000 } = {},
  ) {
    this.tableClient = tableClient
    this.leaseMs = leaseMs
    this.maxWaitMs = maxWaitMs
    this.pollMs = pollMs
    this.tableReady = null
  }

  async _get(partitionKey, rowKey) {
    try {
      return await this.tableClient.getEntity(partitionKey, rowKey)
    } catch (e) {
      if (e.statusCode === 404) return null
      throw e
    }
  }

  async acquire(blobName, owner) {
    try {
      return await this._acquire(blobName, owner)
    } catch (e) {
      if (e instanceof BlobBusyError) throw e
      throw new ProgressStoreUnavailableError(`${e}`, { cause: e })
    }
  }

  async _acquire(blobName, owner) {
    if (!this.tableReady) {
      this.tableReady = this.tableClient.createTable().catch(e => {
        this.tableReady = null
        throw e
      })
    }
    await this.tableReady

    const partitionKey = partitionKeyOf(blobName)
    const rowKey = rowKeyOf(blobName)
    const deadline = Date.now() + this.maxWaitMs
    for (;;) {
      const now = Date.now()
      const row = await this._get(partitionKey, rowKey)
      // a Date: the table service rejects untyped integers above Int32
      const lease = {
        leaseOwner: owner,
        leaseUntil: new Date(now + this.leaseMs),
      }

      if (!row) {
        try {
          const res = await this.tableClient.createEntity({
            partitionKey,
            rowKey,
            blobName,
            createdOn: '',
            processedBlocks: 0,
            firstBlock: '',
            lastBlock: '',
            ...lease,
          })
          return { partitionKey, rowKey, etag: res.etag, state: null }
        } catch (e) {
          if (e.statusCode === 409) continue
          throw e
        }
      }

      if (row.leaseUntil > now && row.leaseOwner !== owner) {
        if (now >= deadline) {
          throw new BlobBusyError(
            `blob "${blobName}" is still being sent by invocation ${row.leaseOwner}`,
          )
        }
        await sleep(this.pollMs)
        continue
      }

      try {
        const res = await this.tableClient.updateEntity(
          { ...row, ...lease },
          'Replace',
          { etag: row.etag },
        )
        const state =
          row.processedBlocks > 0 || row.firstBlock
            ? {
                createdOn: row.createdOn,
                processedBlocks: row.processedBlocks,
                firstBlock: row.firstBlock,
                lastBlock: row.lastBlock,
              }
            : null
        return { partitionKey, rowKey, etag: res.etag, state }
      } catch (e) {
        if (e.statusCode === 412) continue
        throw e
      }
    }
  }

  // false when the progress was not saved: the lease expired and another
  // invocation took the row, or the table could not be written (the lease
  // is then released so the next invocation does not wait for it)
  async commit(
    lease,
    blobName,
    { createdOn, processedBlocks, firstBlock, lastBlock },
  ) {
    try {
      await this.tableClient.updateEntity(
        {
          partitionKey: lease.partitionKey,
          rowKey: lease.rowKey,
          blobName,
          createdOn,
          processedBlocks,
          firstBlock,
          lastBlock,
          leaseOwner: '',
          leaseUntil: new Date(0),
        },
        'Replace',
        { etag: lease.etag },
      )
      return true
    } catch (e) {
      if (e.statusCode !== 412) {
        console.warn(`could not save the progress of "${blobName}": ${e}`)
        await this.release(lease)
      }
      return false
    }
  }

  async release(lease) {
    try {
      await this.tableClient.updateEntity(
        {
          partitionKey: lease.partitionKey,
          rowKey: lease.rowKey,
          leaseOwner: '',
          leaseUntil: new Date(0),
        },
        'Merge',
        { etag: lease.etag },
      )
    } catch (e) {
      console.warn(`could not release the lease of ${lease.rowKey}: ${e}`)
    }
  }
}

module.exports = {
  ProgressStore,
  BlobBusyError,
  ProgressStoreUnavailableError,
}
