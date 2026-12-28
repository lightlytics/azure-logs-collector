const crypto = require('crypto')

const LEASE_SECONDS = 60
const UNKNOWN_HOUR = 'unknown'

class BlobBusyError extends Error {}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

// Flow-log paths carry their hour (.../y=2026/m=12/d=17/h=14/...), so progress
// blobs are grouped by it and whole hours can be deleted once they are over.
// The name is a hash of the blob and its creation time: one position per
// blob generation, and a flow-log name can never address another blob.
const hourOf = blobName =>
  blobName.match(/\/y=(\d{4})\/m=(\d{2})\/d=(\d{2})\/h=(\d{2})\//)

const progressBlobNameOf = (blobName, createdOn) => {
  const h = hourOf(blobName)
  const hour = h ? `h=${h[1]}-${h[2]}-${h[3]}T${h[4]}` : UNKNOWN_HOUR
  const id = crypto
    .createHash('sha256')
    .update(`${blobName}\n${createdOn}`)
    .digest('hex')
  return `${hour}/${id}.json`
}

const validState = saved =>
  saved && Number.isSafeInteger(saved.count) && saved.count >= 0 ? saved : null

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

  // Whether a position was ever saved for this blob generation
  async has(blobName, createdOn) {
    return this.containerClient
      .getBlockBlobClient(progressBlobNameOf(blobName, createdOn))
      .exists()
  }

  async _create(blobClient) {
    if (!this.containerReady) {
      this.containerReady = this.containerClient
        .createIfNotExists()
        .catch(e => {
          this.containerReady = null
          throw e
        })
    }
    await this.containerReady
    try {
      await blobClient.upload('{}', 2, { conditions: { ifNoneMatch: '*' } })
    } catch (e) {
      // created (and possibly leased) by a concurrent invocation
      if (e.statusCode !== 409 && e.statusCode !== 412) throw e
    }
  }

  async acquire(blobName, createdOn) {
    const blobClient = this.containerClient.getBlockBlobClient(
      progressBlobNameOf(blobName, createdOn),
    )
    const leaseClient = blobClient.getBlobLeaseClient()
    const deadline = Date.now() + this.maxWaitMs
    for (;;) {
      try {
        await leaseClient.acquireLease(LEASE_SECONDS)
        break
      } catch (e) {
        if (e.statusCode === 404) {
          await this._create(blobClient)
          continue
        }
        if (e.statusCode !== 409) throw e
        if (Date.now() >= deadline) {
          throw new BlobBusyError(
            `blob "${blobName}" is still being sent by another invocation`,
          )
        }
        await sleep(this.pollMs)
      }
    }

    const lease = { blobClient, leaseClient }
    lease.renew = setInterval(() => this.renew(lease, blobName), this.renewMs)
    try {
      lease.state = validState(
        JSON.parse((await blobClient.downloadToBuffer()).toString()),
      )
      return lease
    } catch (e) {
      await this.release(lease)
      throw e
    }
  }

  async renew(lease, blobName) {
    try {
      await lease.leaseClient.renewLease()
    } catch (e) {
      console.warn(`could not renew the lease of "${blobName}": ${e}`)
    }
  }

  // false when the lease was lost; any other write error is thrown
  async commit(lease, state) {
    const body = JSON.stringify(state)
    try {
      await lease.blobClient.upload(body, Buffer.byteLength(body), {
        conditions: { leaseId: lease.leaseClient.leaseId },
      })
      return true
    } catch (e) {
      if (e.statusCode === 412) return false
      throw e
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
  progressBlobNameOf,
  hourOf,
  UNKNOWN_HOUR,
}
