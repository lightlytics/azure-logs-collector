const isLocalMode =
  ['', 'local', 'dev'].includes(process.env.NODE_ENV) || !process.env.NODE_ENV

module.exports = {
  batchSize: process.env.BATCH_SIZE || 4000,
  apiUrl: process.env.API_URL,
  apiToken: process.env.API_TOKEN,
  apiVersion: process.env.API_VERISON || 'v1',
  streamSecurityTokenHeader: 'X-Lightlytics-Token',
  // Set when Stream Security installs the collector as a log source; sent with every batch
  sourceId: process.env.SOURCE_ID || '',
  streamSecuritySourceIdHeader: 'X-Stream-Source-Id',
  isLocalMode,
  networkTrafficBlobContainer: process.env.NETWORK_TRAFFIC_CONTAINER,
  networkTrafficProgressContainer: 'networktraffic-progress',
  // set by jest
  isTestMode: process.env.NODE_ENV === 'test',
}
