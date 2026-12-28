const zlib = require('zlib')
const { ParseFlows } = require('./flows')
const { flowLogsBatchProto } = require('./models/protobuf/proto')
const { BlobBusyError, hourOf } = require('./progressStore')

const HOUR_MS = 60 * 60 * 1000

// A blob of an hour that ended before `readFrom` holds only earlier records
const endedBefore = (blobName, readFrom) => {
  const h = hourOf(blobName)
  const hourEnd = h && Date.UTC(+h[1], +h[2] - 1, +h[3], +h[4]) + HOUR_MS
  return Boolean(h) && hourEnd <= Date.parse(readFrom)
}

const postRecords = async (httpClient, records) => {
  const flowsBatch = ParseFlows({ records })

  const err = flowLogsBatchProto.verify(flowsBatch)
  if (err) {
    console.error(`Error with the proto format: `, err)
  }

  const msg = flowLogsBatchProto.create(flowsBatch)

  const protoBatch = Buffer.from(
    zlib.gzipSync(Buffer.from(flowLogsBatchProto.encode(msg).finish())),
  ).toString('base64')

  const response = await httpClient.postFlowLogsBatch(
    protoBatch,
    flowsBatch.accountIdString,
    flowsBatch.logs.length,
  )
  return { response, flowCount: flowsBatch.logs.length }
}

// https://learn.microsoft.com/en-us/azure/network-watcher/flow-logs-read
// Azure only appends records to a PT1H.json during its hour, so the first
// `count` records of the blob are the ones already sent. `blobCreatedOn` is
// the trigger's own read: it always belongs to the content being sent.
const sendNewRecords = async ({
  blob,
  blobCreatedOn,
  blobName,
  progressStore,
  send,
  readFrom = '',
}) => {
  const createdOn = blobCreatedOn ? new Date(blobCreatedOn).toISOString() : ''
  // A blob already being read is read on: a redeploy moves READ_FROM, and
  // Azure can append to an hour after it ends
  if (
    readFrom &&
    endedBefore(blobName, readFrom) &&
    !(await progressStore.has(blobName, createdOn))
  ) {
    console.log(`"${blobName}" ended before ${readFrom}, skipped`)
    return 0
  }
  const records = JSON.parse(blob.toString()).records || []

  const lease = await progressStore.acquire(blobName, createdOn)
  const from = lease.state?.count ?? 0
  try {
    if (records.length <= from) {
      console.log(`no new records in "${blobName}"`)
      await progressStore.release(lease)
      return 0
    }
    // a big first send parses and gzips synchronously, starving the timer;
    // a lost lease fails here, before anything is sent
    await lease.leaseClient.renewLease()
    await send(records.slice(from))
  } catch (e) {
    await progressStore.release(lease)
    throw e
  }

  const saved = await progressStore.commit(lease, { count: records.length })
  if (!saved) {
    console.warn(
      `blob "${blobName}": progress not saved, records ${from}-${records.length - 1} may be sent again`,
    )
  }
  return records.length - from
}

const processBlob = async args => {
  try {
    return await sendNewRecords(args)
  } catch (err) {
    if (err instanceof BlobBusyError) {
      console.warn(`${err.message}, will retry`)
    } else {
      console.error(`failed to send "${args.blobName}", will retry: ${err}`)
    }
    throw err
  }
}

module.exports = { processBlob, sendNewRecords, postRecords }
