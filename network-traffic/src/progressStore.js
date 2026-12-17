const LEASE_SECONDS = 60
const UNKNOWN_HOUR = 'unknown'

class BlobBusyError extends Error {}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

// Flow-log paths carry their hour (.../y=2026/m=12/d=17/h=14/...), so progress
// blobs are grouped by it and whole hours can be deleted once they are over.
const hourPrefixOf = blobName => {
  const h = blobName.match(/\/y=(\d{4})\/m=(\d{2})\/d=(\d{2})\/h=(\d{2})\//)
  return h ? `h=${h[1]}-${h[2]}-${h[3]}T${h[4]}` : UNKNOWN_HOUR
}

const progressBlobNameOf = blobName =>
  `${hourPrefixOf(blobName)}/${blobName}.json`

// One small blob per flow-log blob: how many of its records were already sent.
// A blob lease on it keeps two invocations of the same flow-log blob from
// sending the same records.
class ProgressStore {
  constructor(
    containerClient,
    { maxWaitMs = 90 * 1000, pollMs = 1000, renewMs = 20 * 1000 } = {},
  ) {
    this.containerClient = containerClient
    this.maxWaitMs = maxWaitMs
    this.pollMs = pollMs
    this.renewMs = renewMs
    this.containerReady = null
  }

  async _ensureContainer() {
    if (!this.containerReady) {
      this.containerReady = this.containerClient
        .createIfNotExists()
        .catch(e => {
          this.containerReady = null
          throw e
        })
    }
    await this.containerReady
  }

  async _ensureBlob(blobClient) {
    try {
      await blobClient.upload('{}', 2, { conditions: { ifNoneMatch: '*' } })
    } catch (e) {
      if (e.statusCode !== 409 && e.statusCode !== 412) throw e
    }
  }

  async acquire(blobName) {
    await this._ensureContainer()
    const blobClient = this.containerClient.getBlockBlobClient(
      progressBlobNameOf(blobName),
    )
    await this._ensureBlob(blobClient)

    const leaseClient = blobClient.getBlobLeaseClient()
    const deadline = Date.now() + this.maxWaitMs
    for (;;) {
      try {
        await leaseClient.acquireLease(LEASE_SECONDS)
        break
      } catch (e) {
        if (e.statusCode !== 409) throw e
        if (Date.now() >= deadline) {
          throw new BlobBusyError(
            `blob "${blobName}" is still being sent by another invocation`,
          )
        }
        await sleep(this.pollMs)
      }
    }

    const renew = setInterval(
      () =>
        leaseClient
          .renewLease()
          .catch(e =>
            console.warn(`could not renew the lease of "${blobName}": ${e}`),
          ),
      this.renewMs,
    )
    const lease = { blobClient, leaseClient, renew }
    try {
      const saved = JSON.parse((await blobClient.downloadToBuffer()).toString())
      lease.state = Number.isInteger(saved.count) ? saved : null
      return lease
    } catch (e) {
      await this.release(lease)
      throw e
    }
  }

  // false when the progress could not be saved (the lease was lost)
  async commit(lease, blobName, state) {
    const body = JSON.stringify(state)
    try {
      await lease.blobClient.upload(body, Buffer.byteLength(body), {
        conditions: { leaseId: lease.leaseClient.leaseId },
      })
      return true
    } catch (e) {
      console.warn(`could not save the progress of "${blobName}": ${e}`)
      return false
    } finally {
      await this.release(lease)
    }
  }

  async release(lease) {
    clearInterval(lease.renew)
    try {
      await lease.leaseClient.releaseLease()
    } catch (e) {
      console.warn(`could not release the progress lease: ${e}`)
    }
  }
}

module.exports = {
  ProgressStore,
  BlobBusyError,
  hourPrefixOf,
  progressBlobNameOf,
  UNKNOWN_HOUR,
}
