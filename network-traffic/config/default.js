const isLocalMode =
  ['', 'local', 'dev'].includes(process.env.NODE_ENV) || !process.env.NODE_ENV

module.exports = {
  batchSize: process.env.BATCH_SIZE || 4000,
  apiUrl: process.env.API_URL,
  apiToken: process.env.API_TOKEN,
  apiVersion: process.env.API_VERISON || 'v1',
  streamSecurityTokenHeader: 'X-Lightlytics-Token',
  // Set when Stream Security installs the collector as a log source
  sourceId: (process.env.SOURCE_ID || '').trim(),
  streamSecuritySourceIdHeader: 'X-Stream-Source-Id',
  // Set with it: blobs of hours that ended before this time aren't read
  readFrom: (process.env.READ_FROM || '').trim(),
  isLocalMode,
  networkTrafficBlobContainer: process.env.NETWORK_TRAFFIC_CONTAINER,
  networkTrafficProgressContainer: 'networktraffic-progress',
  // set by jest
  isTestMode: process.env.NODE_ENV === 'test',
}
