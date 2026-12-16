const zlib = require('zlib')
const { ParseFlows } = require('./flows')
const { flowLogsBatchProto } = require('./models/protobuf/proto')

// https://learn.microsoft.com/en-us/azure/network-watcher/flow-logs-read
// A flow-log PT1H.json is a block blob: an opening block '{"records":[',
// one block per record (",{...}" from the second one on), and a closing
// block ']}' that Azure commits again after every appended record.
const OPEN_BLOCK_SIZE = 12
const CLOSE_BLOCK_SIZE = 2

class UnexpectedLayoutError extends Error {}

const isFlowLogLayout = blocks =>
  blocks.length >= 2 &&
  blocks[0].size === OPEN_BLOCK_SIZE &&
  blocks[blocks.length - 1].size === CLOSE_BLOCK_SIZE

const parseRecords = buffer => {
  const text = buffer.toString('utf8').replace(/^\s*,/, '')
  try {
    return JSON.parse(`[${text}]`)
  } catch (e) {
    throw new UnexpectedLayoutError(`new blocks are not whole records: ${e}`)
  }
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

// Sends the records appended to the blob since the last successful send, and
// only then saves the new position (at-least-once). Returns the number of
// records sent; throws UnexpectedLayoutError when the blob does not have the
// flow-log block layout.
const sendNewRecords = async ({
  blobName,
  blobClient,
  progressStore,
  owner,
  send,
}) => {
  const lease = await progressStore.acquire(blobName, owner)
  try {
    const { committedBlocks, etag } = await blobClient.getBlockList('committed')
    const blocks = committedBlocks || []
    if (!isFlowLogLayout(blocks)) {
      throw new UnexpectedLayoutError(
        `${blocks.length} blocks, first ${blocks[0]?.size} bytes, last ${blocks[blocks.length - 1]?.size} bytes`,
      )
    }

    // block 0 is the opening block; the closing block is never processed
    const recordsEnd = blocks.length - 1
    let from = Math.max(1, lease.state?.processedBlocks || 0)
    if (
      lease.state &&
      (lease.state.processedBlocks > recordsEnd ||
        lease.state.firstBlock !== blocks[0].name)
    ) {
      console.warn(
        `blob "${blobName}" was recreated or truncated (saved ${lease.state.processedBlocks} blocks, now ${recordsEnd}), sending it from the start`,
      )
      from = 1
    }

    let sent = 0
    if (from < recordsEnd) {
      let offset = 0
      for (let i = 0; i < from; i++) offset += blocks[i].size
      let count = 0
      for (let i = from; i < recordsEnd; i++) count += blocks[i].size

      const buffer = await blobClient.downloadToBuffer(offset, count, {
        conditions: { ifMatch: etag },
      })
      const records = parseRecords(buffer)
      if (records.length) await send(records)
      sent = records.length
    }

    const saved = await progressStore.commit(lease, blobName, {
      processedBlocks: recordsEnd,
      firstBlock: blocks[0].name,
      blobEtag: etag,
    })
    if (!saved) {
      console.warn(
        `blob "${blobName}": lease expired before the progress was saved, another invocation may send blocks ${from}-${recordsEnd - 1} again`,
      )
    }
    return sent
  } catch (e) {
    await progressStore.release(lease)
    throw e
  }
}

module.exports = {
  sendNewRecords,
  postRecords,
  UnexpectedLayoutError,
}
