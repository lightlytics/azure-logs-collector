const { app } = require('@azure/functions')
const config = require('config')
const { BlobServiceClient } = require('@azure/storage-blob')
const { RestClient } = require('../restClient')
const { ProgressStore } = require('../progressStore')
const { processBlob, postRecords } = require('../newRecords')
const { cleanupProgress } = require('../progressCleanup')

const container = config.get('networkTrafficBlobContainer')
const blobService = BlobServiceClient.fromConnectionString(
  process.env.AzureWebJobsStorage,
)
const containerClient = blobService.getContainerClient(container)
const progressContainerClient = blobService.getContainerClient(
  config.get('networkTrafficProgressContainer'),
)
const progressStore = new ProgressStore(progressContainerClient)

app.storageBlob('networkTrafficCollector', {
  path: `${container}/{name}`,
  connection: 'AzureWebJobsStorage',
  handler: async (blob, context) => {
    const blobName = context.triggerMetadata.name
    console.log(`blob: "${blobName}"`)
    const httpClient = new RestClient({ apiPath: 'collection/flowlogs' })

    const send = async records => {
      const { response, flowCount } = await postRecords(httpClient, records)
      context.log(
        `Sent ${records.length} records (${flowCount} flow records) of "${blobName}" and got: `,
        response,
      )
    }

    await processBlob({
      blob,
      blobCreatedOn: context.triggerMetadata.properties?.createdOn,
      blobName,
      blobClient: containerClient.getBlockBlobClient(blobName),
      progressStore,
      send,
    })
  },
})

app.timer('networkTrafficProgressCleanup', {
  schedule: '0 7 * * * *',
  handler: async (_timer, context) => {
    const deleted = await cleanupProgress(progressContainerClient)
    context.log(`deleted ${deleted} old progress blobs`)
  },
})
