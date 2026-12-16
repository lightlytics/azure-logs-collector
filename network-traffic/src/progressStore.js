const PARTITION_KEY = 'blob'

class BlobBusyError extends Error {}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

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

  async _get(rowKey) {
    try {
      return await this.tableClient.getEntity(PARTITION_KEY, rowKey)
    } catch (e) {
      if (e.statusCode === 404) return null
      throw e
    }
  }

  // Resolves to { rowKey, etag, state } once this invocation holds the lease;
  // state is the saved progress, or null for a blob seen for the first time.
  async acquire(blobName, owner) {
    if (!this.tableReady) {
      this.tableReady = this.tableClient.createTable().catch(e => {
        this.tableReady = null
        throw e
      })
    }
    await this.tableReady

    const rowKey = encodeURIComponent(blobName)
    const deadline = Date.now() + this.maxWaitMs
    for (;;) {
      const now = Date.now()
      const row = await this._get(rowKey)
      // a Date: the table service rejects untyped integers above Int32
      const lease = {
        leaseOwner: owner,
        leaseUntil: new Date(now + this.leaseMs),
      }

      if (!row) {
        try {
          const res = await this.tableClient.createEntity({
            partitionKey: PARTITION_KEY,
            rowKey,
            blobName,
            processedBlocks: 0,
            firstBlock: '',
            blobEtag: '',
            ...lease,
          })
          return { rowKey, etag: res.etag, state: null }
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
                processedBlocks: row.processedBlocks,
                firstBlock: row.firstBlock,
                blobEtag: row.blobEtag,
              }
            : null
        return { rowKey, etag: res.etag, state }
      } catch (e) {
        if (e.statusCode === 412) continue
        throw e
      }
    }
  }

  // Saves the new progress and frees the lease. Returns false when the lease
  // expired and another invocation took the row in the meantime.
  async commit(lease, blobName, { processedBlocks, firstBlock, blobEtag }) {
    try {
      await this.tableClient.updateEntity(
        {
          partitionKey: PARTITION_KEY,
          rowKey: lease.rowKey,
          blobName,
          processedBlocks,
          firstBlock,
          blobEtag,
          leaseOwner: '',
          leaseUntil: new Date(0),
        },
        'Replace',
        { etag: lease.etag },
      )
      return true
    } catch (e) {
      if (e.statusCode === 412) return false
      throw e
    }
  }

  // Frees the lease and keeps the saved progress as it was.
  async release(lease) {
    try {
      await this.tableClient.updateEntity(
        {
          partitionKey: PARTITION_KEY,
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
}
