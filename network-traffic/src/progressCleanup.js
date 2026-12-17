const { UNKNOWN_HOUR } = require('./progressStore')

const HOUR_MS = 60 * 60 * 1000
// Azure can append the last minutes of an hour well after it ends; a progress
// blob deleted before that would make the late append resend the whole blob.
const KEEP_HOURS_AFTER_END = 3

const hourStartOf = prefix => {
  const m = prefix.match(/^h=(\d{4})-(\d{2})-(\d{2})T(\d{2})\/$/)
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4]) : null
}

const deleteBlob = async (containerClient, name) => {
  try {
    await containerClient.deleteBlob(name)
    return 1
  } catch (e) {
    // leased (still being sent) or already gone: the next run takes it
    console.warn(`could not delete progress blob "${name}": ${e}`)
    return 0
  }
}

const cleanupProgress = async (containerClient, now = Date.now()) => {
  if (!(await containerClient.exists())) return 0
  const cutoff = now - (KEEP_HOURS_AFTER_END + 1) * HOUR_MS
  let deleted = 0
  for await (const item of containerClient.listBlobsByHierarchy('/')) {
    if (item.kind !== 'prefix') continue
    const unknown = item.name === `${UNKNOWN_HOUR}/`
    const hourStart = hourStartOf(item.name)
    if (!unknown && (hourStart === null || hourStart > cutoff)) continue
    for await (const blob of containerClient.listBlobsFlat({
      prefix: item.name,
    })) {
      if (unknown && blob.properties.lastModified.getTime() > cutoff) continue
      deleted += await deleteBlob(containerClient, blob.name)
    }
  }
  return deleted
}

module.exports = { cleanupProgress, KEEP_HOURS_AFTER_END }
