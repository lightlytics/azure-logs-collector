const zlib = require('zlib')
const { ParseFlows } = require('./flows')
const { flowLogsBatchProto } = require('./models/protobuf/proto')
const {
  BlobBusyError,
  ProgressStoreUnavailableError,
} = require('./progressStore')

// https://learn.microsoft.com/en-us/azure/network-watcher/flow-logs-read
// A flow-log PT1H.json is a block blob: an opening block '{"records":[',
// one block per record (",{...}" from the second one on), and a closing
// block ']}' that Azure commits again after every appended record.
const OPEN_BLOCK_SIZE = 12
const CLOSE_BLOCK_SIZE = 2
const DOWNLOAD_RETRIES = 2

class UnexpectedLayoutError extends Error {}

const isFlowLogLayout = blocks =>
  blocks.length >= 2 &&
  blocks[0].size === OPEN_BLOCK_SIZE &&
  blocks[blocks.length - 1].size === CLOSE_BLOCK_SIZE

const isStale = (state, createdOn, blocks, recordsEnd) =>
  state.createdOn !== createdOn ||
  state.processedBlocks > recordsEnd ||
  state.firstBlock !== blocks[0].name ||
  state.lastBlock !== blocks[state.processedBlocks - 1]?.name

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

// null when the blob kept changing between the block list and the download
const readNewRecords = async (blobName, blobClient, state) => {
  for (let attempt = 0; ; attempt++) {
    // a blob recreated with the same block ids is only told apart by this
    const createdOn =
      (await blobClient.getProperties()).createdOn?.toISOString() || ''
    const { committedBlocks, etag } = await blobClient.getBlockList('committed')
    const blocks = committedBlocks || []
    if (!isFlowLogLayout(blocks)) {
      throw new UnexpectedLayoutError(
        `${blocks.length} blocks, first ${blocks[0]?.size} bytes, last ${blocks[blocks.length - 1]?.size} bytes`,
      )
    }

    // block 0 is the opening block; the closing block is never processed
    const recordsEnd = blocks.length - 1
    let from = Math.max(1, state?.processedBlocks || 0)
    if (state && isStale(state, createdOn, blocks, recordsEnd)) {
      console.warn(
        `blob "${blobName}" was recreated or truncated (saved ${state.processedBlocks} blocks, now ${recordsEnd}), sending it from the start`,
      )
      from = 1
    }
    const progress = {
      createdOn,
      processedBlocks: recordsEnd,
      firstBlock: blocks[0].name,
      lastBlock: blocks[recordsEnd - 1].name,
    }
    if (from >= recordsEnd) return { records: [], from, progress }

    let offset = 0
    for (let i = 0; i < from; i++) offset += blocks[i].size
    let count = 0
    for (let i = from; i < recordsEnd; i++) count += blocks[i].size

    try {
      const buffer = await blobClient.downloadToBuffer(offset, count, {
        conditions: { ifMatch: etag },
      })
      return { records: parseRecords(buffer), from, progress }
    } catch (e) {
      if (e.statusCode !== 412) throw e
      if (attempt === DOWNLOAD_RETRIES) return null
    }
  }
}

const sendNewRecords = async ({
  blobName,
  blobClient,
  progressStore,
  owner,
  send,
}) => {
  const lease = await progressStore.acquire(blobName, owner)
  try {
    const read = await readNewRecords(blobName, blobClient, lease.state)
    if (!read) {
      console.warn(
        `blob "${blobName}" kept changing while it was read, leaving it to the trigger of its newer version`,
      )
      await progressStore.release(lease)
      return 0
    }

    const { records, from, progress } = read
    if (records.length) await send(records)
    else console.log(`no new records in "${blobName}"`)

    const saved = await progressStore.commit(lease, blobName, progress)
    if (!saved) {
      console.warn(
        `blob "${blobName}": progress not saved, another invocation may send blocks ${from}-${progress.processedBlocks - 1} again`,
      )
    }
    return records.length
  } catch (e) {
    await progressStore.release(lease)
    throw e
  }
}

const fallbackReason = async args => {
  try {
    await sendNewRecords(args)
    return null
  } catch (err) {
    if (err instanceof UnexpectedLayoutError) {
      return `unexpected flow-log blob layout in "${args.blobName}" (${err.message})`
    }
    if (err instanceof ProgressStoreUnavailableError) {
      return `progress store unavailable for "${args.blobName}" (${err.message})`
    }
    throw err
  }
}

const processBlob = async ({ blob, ...args }) => {
  try {
    const reason = await fallbackReason(args)
    if (reason) {
      console.warn(`${reason}, sending whole blob without saving progress`)
      const { records } = JSON.parse(blob.toString())
      if (records?.length) await args.send(records)
    }
  } catch (err) {
    if (err instanceof BlobBusyError) {
      console.warn(`${err.message}, will retry`)
    } else {
      console.error(`failed to send "${args.blobName}", will retry: ${err}`)
    }
    throw err
  }
}

module.exports = {
  processBlob,
  sendNewRecords,
  postRecords,
  UnexpectedLayoutError,
}
