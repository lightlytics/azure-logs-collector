const zlib = require('zlib')
const { ParseFlows } = require('./flows')
const { flowLogsBatchProto } = require('./models/protobuf/proto')
const { BlobBusyError } = require('./progressStore')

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
// `count` records of the blob are the ones already sent.
const sendNewRecords = async ({
  blob,
  blobCreatedOn,
  blobName,
  blobClient,
  progressStore,
  send,
}) => {
  const records = JSON.parse(blob.toString()).records || []
  // the trigger's own read, so content and creation time are one blob version
  const created = blobCreatedOn || (await blobClient.getProperties()).createdOn
  const createdOn = created ? new Date(created).toISOString() : ''

  const lease = await progressStore.acquire(blobName)
  let from
  try {
    const saved = lease.state
    from = saved && saved.createdOn === createdOn ? saved.count : 0
    if (saved && from === 0 && saved.count > 0) {
      console.warn(
        `blob "${blobName}" was recreated (saved ${saved.count} records), sending it from the start`,
      )
    }
    if (records.length <= from) {
      console.log(`no new records in "${blobName}"`)
      await progressStore.release(lease)
      return 0
    }
    // a big first send parses and gzips synchronously, starving the timer
    await progressStore.renew(lease, blobName)
    await send(records.slice(from))
  } catch (e) {
    await progressStore.release(lease)
    throw e
  }

  const saved = await progressStore.commit(lease, blobName, {
    count: records.length,
    createdOn,
  })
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
