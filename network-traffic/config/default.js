const isLocalMode =
  ['', 'local', 'dev'].includes(process.env.NODE_ENV) || !process.env.NODE_ENV

module.exports = {
  batchSize: process.env.BATCH_SIZE || 4000,
  apiUrl: process.env.API_URL,
  apiToken: process.env.API_TOKEN,
  apiVersion: process.env.API_VERISON || 'v1',
  streamSecurityTokenHeader: 'X-Lightlytics-Token',
  isLocalMode,
  networkTrafficBlobContainer: process.env.NETWORK_TRAFFIC_CONTAINER,
  // per-blob send progress, in the AzureWebJobsStorage account
  progressTableName:
    process.env.NETWORK_TRAFFIC_PROGRESS_TABLE || 'networktrafficprogress',
  // set by jest
  isTestMode: process.env.NODE_ENV === 'test',
}
