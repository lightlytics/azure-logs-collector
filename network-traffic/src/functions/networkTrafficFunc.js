const { app } = require('@azure/functions')
const config = require('config')
const { BlobServiceClient } = require('@azure/storage-blob')
const { TableClient } = require('@azure/data-tables')
const { RestClient } = require('../restClient')
const { ProgressStore } = require('../progressStore')
const { processBlob, postRecords } = require('../newRecords')

const container = config.get('networkTrafficBlobContainer')
const connectionString = process.env.AzureWebJobsStorage
const containerClient =
  BlobServiceClient.fromConnectionString(connectionString).getContainerClient(
    container,
  )
const progressStore = new ProgressStore(
  TableClient.fromConnectionString(connectionString, 'networktrafficprogress'),
)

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
      blobName,
      blobClient: containerClient.getBlockBlobClient(blobName),
      progressStore,
      owner: context.invocationId,
      send,
    })
  },
})
